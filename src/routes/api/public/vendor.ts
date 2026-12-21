import { createFileRoute } from "@tanstack/react-router";
import {
  isCeoEmail,
  isFounderEmail,
  json,
  normalizeBuild,
  rateLimited,
  requireStudent,
} from "@/lib/edu-verification.server";
import {
  cleanUrl,
  homeDomainFor,
  ensureProfile,
  qualifyReferralFor,
  safeDomain,
  str,
} from "@/lib/vendu-core.server";

type Body = Record<string, unknown>;
type Row = Record<string, unknown>;

/** Optional vendor pickup coordinate — stored only when the vendor shares it.
 *  Exact coordinates are returned to the owner only, never to other students. */
function coord(value: unknown, max: number): number | null {
  const n = Number(value);
  return Number.isFinite(n) && Math.abs(n) <= max && n !== 0 ? n : null;
}

type ServiceIn = {
  id?: unknown;
  title?: unknown;
  price?: unknown;
  priceLabel?: unknown;
  description?: unknown;
  promo?: unknown;
  promoEndsAt?: unknown;
};

/** Founder photo links: plain https URLs only. */
function safeLink(raw: unknown): string | null {
  const v = typeof raw === "string" ? raw.trim().slice(0, 600) : "";
  if (!v) return null;
  const withScheme = /^https:\/\//i.test(v) ? v : `https://${v}`;
  try {
    const u = new URL(withScheme);
    return u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Payment handles are private. Other students only ever see method NAMES
 * (the small green pills); the handle/link stays on the server until the
 * seller confirms that buyer and booking (handled in the messages flow).
 * Raw payment web addresses are never accepted or stored.
 */
const PAYMENT_KEY = /^[a-z][a-z0-9 _-]{0,23}$/i;
function sanitizePayments(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>).slice(0, 8)) {
    const name = key.trim();
    const handle = typeof value === "string" ? value.trim().slice(0, 120) : "";
    if (!PAYMENT_KEY.test(name) || !handle) continue;
    if (/:\/\//.test(handle) || /\s/.test(handle)) continue; // no raw URLs, no free text
    out[name] = handle;
  }
  return out;
}
function paymentMethodNames(payments: unknown): string[] {
  if (!payments || typeof payments !== "object" || Array.isArray(payments)) return [];
  return Object.entries(payments as Record<string, unknown>)
    .filter(([k, v]) => PAYMENT_KEY.test(k.trim()) && typeof v === "string" && v.trim())
    .map(([k]) => k.trim())
    .slice(0, 8);
}

/** Short display labels: markup characters are removed before saving. */
function plainLabel(raw: unknown, max: number): string {
  return str(raw, max * 2)
    .replace(/[<>"`\\]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

const BOOST_MS = 72 * 3600 * 1000; // a user boost lasts 72 hours
const BOOST_COOLDOWN_MS = 72 * 3600 * 1000; // then 72 hours before the next one

/** A boost counts while the flag is on and fresh — the Founder's never expires. */
function boostActive(v: Row): boolean {
  if (!v["boosted"]) return false;
  if (v["founder_page"]) return true;
  const at = Date.parse(String(v["boosted_at"] ?? ""));
  return !!at && Date.now() - at < BOOST_MS;
}

function shapeVendor(
  v: Row,
  services: Row[],
  photos: Row[],
  viewerEmail: string,
  ownerProfileId: string | null,
  ownerSocials: Record<string, unknown>,
) {
  const ownerEmail = String(v["owner_email"] ?? "").toLowerCase();
  const mine = ownerEmail === viewerEmail;
  const methods = paymentMethodNames(v["payments"]);
  return {
    id: v["id"],
    // Private fields are owner-only. Other students get an opaque profile id
    // and a `mine` flag instead of the owner's email.
    ownerEmail: mine ? ownerEmail : "",
    ownerId: ownerProfileId,
    mine,
    founder: !!v["founder_page"],
    live: false, // presence is never shown to other students
    campusDomain: v["campus_domain"],
    shopName: v["shop_name"],
    tagline: v["tagline"] ?? "",
    category: plainLabel(v["category"], 40),
    accentColor: v["accent_color"] ?? "",
    layout: v["layout"] ?? "window",
    avatarUrl: cleanUrl(v["avatar_url"]) ?? "",
    badges: Array.isArray(v["badges"]) ? (v["badges"] as unknown[]).slice(0, 2) : [],
    availability: v["availability"] ?? "",
    pickupLabel: v["pickup_label"] ?? "",
    pickupLat: mine ? (v["pickup_lat"] ?? null) : null,
    pickupLng: mine ? (v["pickup_lng"] ?? null) : null,
    // Names only for everyone else; the owner sees their own saved handles
    // so they can edit them. `payments` keeps the old shape with boolean
    // values so name-only chips render without ever carrying a handle.
    paymentMethods: methods,
    payments: mine
      ? sanitizePayments(v["payments"])
      : Object.fromEntries(methods.map((m) => [m, true])),
    socials: mine ? ownerSocials : {},
    boosted: boostActive(v),
    createdAt: v["created_at"],
    services: services
      .filter((s) => s["vendor_id"] === v["id"])
      .slice(0, 30)
      .map((s) => ({
        id: s["id"],
        title: s["title"],
        priceCents: s["price_cents"],
        priceLabel: s["price_label"] ?? "",
        description: s["description"] ?? "",
        promo: s["promo"] ?? "",
        promoEndsAt: s["promo_ends_at"],
      })),
    photos: photos
      .filter((p) => p["vendor_id"] === v["id"])
      .slice(0, 12)
      .map((p) => ({
        id: p["id"],
        url: cleanUrl(p["url"], 800000) ?? "",
        caption: p["caption"] ?? "",
        link: v["founder_page"] ? (safeLink(p["link_url"]) ?? "") : "",
        serviceId: p["service_id"],
      }))
      .filter((p) => p.url),
  };
}

/** Real storefronts: published once, visible to verified students on that campus. */
export const Route = createFileRoute("/api/public/vendor")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const length = Number(request.headers.get("content-length") ?? 0);
        if (length > 10_000_000)
          return json({ ok: false, message: "That upload is too large." }, 413);
        let raw: Body;
        try {
          raw = (await request.json()) as Body;
        } catch {
          return json({ ok: false, message: "Bad request." }, 400);
        }
        const action = str(raw["action"], 24);
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

        // Every read and write requires a verified student. Campus is derived
        // server-side from the account/profile, never from the request body.
        // The Founder / internal CEO accounts may view another campus, but
        // private fields stay stripped for them exactly like everyone else.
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
          // user_blocks ships in the Dec 20 lockdown migration; until it is
          // applied live this returns empty and moderation filtering applies.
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
            /* table not live yet */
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

        async function loadVendors(filter: { domain?: string; id?: string; owner?: string }) {
          const limit = Math.min(100, Math.max(1, Number(raw["limit"]) || 60));
          const offset = Math.min(1000, Math.max(0, Number(raw["offset"]) || 0));
          let q = supabaseAdmin
            .from("vendors")
            .select("*")
            .eq("build", build)
            .order("boosted", { ascending: false })
            .order("updated_at", { ascending: false })
            .range(offset, offset + limit - 1);
          /* The Founder's page shows at every school. */
          if (filter.domain) q = q.or(`campus_domain.eq.${filter.domain},founder_page.eq.true`);
          if (filter.id) q = q.eq("id", filter.id);
          if (filter.owner) q = q.eq("owner_email", filter.owner);
          if (!filter.owner) q = q.eq("published", true);
          const { data: vendors, error } = await q;
          if (error) return null;
          let rows = (vendors ?? []) as unknown as Row[];

          if (!filter.owner) {
            const [blocked, moderated] = await Promise.all([blockedEmails(), moderationTargets()]);
            rows = rows.filter((r) => {
              const owner = String(r["owner_email"] ?? "").toLowerCase();
              if (owner === email) return true;
              if (blocked.has(owner)) return false;
              if (moderated.has(String(r["id"] ?? "").toLowerCase())) return false;
              if (moderated.has(owner)) return false;
              // Same-campus only (Founder page and internal viewers excepted).
              if (!internal && !r["founder_page"] && r["campus_domain"] !== homeDomain)
                return false;
              return true;
            });
          }
          if (!rows.length) return [];
          // Lazily clear user boosts that aged past 72h (founder exempt).
          // boosted_at is kept so the cooldown below can be enforced.
          const stale = rows
            .filter((r) => r["boosted"] && !r["founder_page"] && !boostActive(r))
            .map((r) => r["id"] as string);
          if (stale.length) {
            await supabaseAdmin.from("vendors").update({ boosted: false }).in("id", stale);
            for (const r of rows) if (stale.includes(r["id"] as string)) r["boosted"] = false;
          }
          const ids = rows.map((r) => r["id"] as string);
          const [{ data: services, error: sErr }, { data: photos, error: pErr }] =
            await Promise.all([
              supabaseAdmin
                .from("vendor_services")
                .select("*")
                .in("vendor_id", ids)
                .order("sort_order", { ascending: true })
                .limit(3000),
              supabaseAdmin
                .from("vendor_photos")
                .select("*")
                .in("vendor_id", ids)
                .order("sort_order", { ascending: true })
                .limit(1200),
            ]);
          if (sErr || pErr) return null;
          const owners = rows
            .map((r) => String(r["owner_email"] ?? "").toLowerCase())
            .filter(Boolean);
          const { data: profiles } = owners.length
            ? await supabaseAdmin.from("profiles").select("id,email,socials").in("email", owners)
            : { data: [] };
          const profileByEmail = new Map(
            ((profiles ?? []) as unknown as Row[]).map((p) => [
              String(p["email"] ?? "").toLowerCase(),
              p,
            ]),
          );
          const shaped = rows.map((r) => {
            const owner = String(r["owner_email"] ?? "").toLowerCase();
            const profile = profileByEmail.get(owner);
            return shapeVendor(
              r,
              (services ?? []) as unknown as Row[],
              (photos ?? []) as unknown as Row[],
              email,
              profile ? String(profile["id"] ?? "") || null : null,
              profile && profile["socials"] && typeof profile["socials"] === "object"
                ? (profile["socials"] as Record<string, unknown>)
                : {},
            );
          });
          // Boosted VendUs first (stable sort keeps updated_at order within each group).
          shaped.sort((a, b) => Number(b.boosted) - Number(a.boosted));
          return shaped;
        }

        if (action === "list") {
          if (!viewDomain) return json({ ok: true, vendors: [] });
          const vendors = await loadVendors({ domain: viewDomain });
          if (!vendors)
            return json({ ok: false, message: "Storefronts are unavailable right now." }, 500);
          return json({ ok: true, vendors });
        }

        if (action === "get") {
          const id = str(raw["id"], 64);
          if (!/^[0-9a-f-]{36}$/i.test(id))
            return json({ ok: false, message: "Missing storefront." }, 400);
          const list = await loadVendors({ id });
          if (!list)
            return json({ ok: false, message: "Storefronts are unavailable right now." }, 500);
          // Cross-campus, blocked, or moderated storefronts look like they
          // do not exist; no existence oracle for other campuses.
          if (!list[0]) return json({ ok: false, message: "That storefront is gone." }, 404);
          return json({ ok: true, vendor: list[0] });
        }

        if (action === "mine") {
          const list = await loadVendors({ owner: email });
          if (!list)
            return json({ ok: false, message: "Storefronts are unavailable right now." }, 500);
          return json({ ok: true, vendor: list[0] ?? null });
        }

        if (action === "rename") {
          const shopName = str(raw["shopName"], 60);
          if (!shopName) return json({ ok: false, message: "Add a Vendor Name." }, 400);
          const { data, error } = await supabaseAdmin
            .from("vendors")
            .update({ shop_name: shopName })
            .eq("owner_email", email)
            .eq("build", build)
            .select("id,shop_name")
            .maybeSingle();
          if (error) return json({ ok: false, message: "Could not rename your storefront." }, 500);
          if (!data) return json({ ok: false, message: "Save your storefront first." }, 404);
          return json({ ok: true, vendorName: data.shop_name });
        }

        if (action === "publish") {
          if (await rateLimited(email, "vendor_publish", 30, 60 * 60 * 1000))
            return json({ ok: false, message: "Too many saves. Try again in a bit." }, 429);
          const shopName = str(raw["shopName"], 60);
          if (!shopName) return json({ ok: false, message: "Give your storefront a name." }, 400);
          /* A storefront lives on the owner's own campus, derived server-side. */
          const domain = homeDomain;
          if (!domain) return json({ ok: false, message: "Pick your campus first." }, 400);

          const badges = Array.isArray(raw["badges"])
            ? (raw["badges"] as unknown[])
                .slice(0, 2)
                .map((b) => str(b, 40))
                .filter(Boolean)
            : [];
          const published = raw["published"] === undefined ? true : !!raw["published"];

          const row = {
            owner_email: email,
            build,
            campus_domain: domain,
            shop_name: shopName,
            tagline: str(raw["tagline"], 140) || null,
            category: plainLabel(raw["category"], 40) || null,
            accent_color: /^#[0-9a-f]{6}$/i.test(str(raw["accentColor"], 7))
              ? str(raw["accentColor"], 7)
              : null,
            layout: str(raw["layout"], 20) || "window",
            avatar_url: cleanUrl(raw["avatarUrl"], 800000),
            badges,
            availability: str(raw["availability"], 160) || null,
            pickup_label: str(raw["pickupLabel"], 80) || null,
            pickup_lat: coord(raw["pickupLat"], 90),
            pickup_lng: coord(raw["pickupLng"], 180),
            payments: isFounderEmail(email) ? {} : sanitizePayments(raw["payments"]),
            founder_page: isFounderEmail(email),
            published,
          };

          const { data: saved, error } = await supabaseAdmin
            .from("vendors")
            .upsert(row as never, { onConflict: "owner_email,build" })
            .select("*")
            .maybeSingle();
          if (error || !saved)
            return json({ ok: false, message: "Could not publish your storefront." }, 500);
          const vendorId = (saved as unknown as Row)["id"] as string;

          /* Founder's VendU is always boosted: it rides the Featured rotation
             at every school without needing the top spot. */
          if (isFounderEmail(email)) {
            const { error: boostErr } = await supabaseAdmin
              .from("vendors")
              .update({ boosted: true, boosted_at: new Date().toISOString() } as never)
              .eq("id", vendorId);
            if (boostErr)
              return json({ ok: false, message: "Saved, but the boost did not apply." }, 500);
          }

          if (Array.isArray(raw["services"])) {
            const services = (raw["services"] as ServiceIn[]).slice(0, 30);
            const rows = services
              .map((s, i) => {
                const price = Number(s.price);
                const promoEnd = s.promoEndsAt ? new Date(String(s.promoEndsAt)) : null;
                return {
                  vendor_id: vendorId,
                  title: str(s.title, 80),
                  price_cents:
                    Number.isFinite(price) && price >= 0
                      ? Math.min(1_000_000, Math.round(price * 100))
                      : null,
                  price_label: str(s.priceLabel, 40) || null,
                  description: str(s.description, 400) || null,
                  promo: str(s.promo, 40) || null,
                  promo_ends_at:
                    promoEnd && !Number.isNaN(promoEnd.getTime()) ? promoEnd.toISOString() : null,
                  sort_order: i,
                };
              })
              .filter((s) => s.title);
            const { error: delErr } = await supabaseAdmin
              .from("vendor_services")
              .delete()
              .eq("vendor_id", vendorId);
            if (delErr) return json({ ok: false, message: "Could not save your services." }, 500);
            if (rows.length) {
              const { error: insErr } = await supabaseAdmin.from("vendor_services").insert(rows);
              if (insErr) return json({ ok: false, message: "Could not save your services." }, 500);
            }
          }

          if (Array.isArray(raw["photos"])) {
            const rows = (raw["photos"] as unknown[])
              .slice(0, 12)
              .map((p, i) => {
                const obj = (p && typeof p === "object" ? p : { url: p }) as Row;
                return {
                  vendor_id: vendorId,
                  url: cleanUrl(obj["url"], 800000) ?? "",
                  caption: str(obj["caption"], isFounderEmail(email) ? 400 : 120) || null,
                  link_url: isFounderEmail(email) ? safeLink(obj["link"]) : null,
                  sort_order: i,
                };
              })
              .filter((p) => p.url);
            const { error: delErr } = await supabaseAdmin
              .from("vendor_photos")
              .delete()
              .eq("vendor_id", vendorId);
            if (delErr) return json({ ok: false, message: "Could not save your photos." }, 500);
            if (rows.length) {
              const { error: insErr } = await supabaseAdmin.from("vendor_photos").insert(rows);
              if (insErr) return json({ ok: false, message: "Could not save your photos." }, 500);
            }
          }

          await ensureProfile(email);
          const { error: profileErr } = await supabaseAdmin
            .from("profiles")
            .update({ vendor_mode: true, last_seen_at: new Date().toISOString() })
            .eq("email", email);
          if (profileErr)
            return json({ ok: false, message: "Saved, but your profile did not update." }, 500);
          /* Publishing a real storefront is what makes an invite count.
             Saving an unpublished draft does not qualify a referral. */
          if (published) await qualifyReferralFor(email);

          const list = await loadVendors({ owner: email });
          if (!list)
            return json({ ok: false, message: "Saved. Reload to see your storefront." }, 500);
          return json({ ok: true, vendor: list[0] ?? null });
        }

        if (action === "unpublish") {
          const { data, error } = await supabaseAdmin
            .from("vendors")
            .update({ published: false })
            .eq("owner_email", email)
            .eq("build", build)
            .select("id");
          if (error) return json({ ok: false, message: "Could not unpublish." }, 500);
          if (!data?.length)
            return json({ ok: false, message: "Save your storefront first." }, 404);
          return json({ ok: true });
        }

        if (action === "boost" || action === "unboost") {
          if (await rateLimited(email, "vendor_boost", 20, 60 * 60 * 1000))
            return json({ ok: false, message: "Too many boost changes. Try again in a bit." }, 429);
          const on = action === "boost";
          const { data: mine, error: mineErr } = await supabaseAdmin
            .from("vendors")
            .select("*")
            .eq("owner_email", email)
            .eq("build", build)
            .maybeSingle();
          if (mineErr) return json({ ok: false, message: "Could not update boost." }, 500);
          if (!mine) return json({ ok: false, message: "Publish your VendU first." }, 400);
          const row = mine as unknown as Row;
          if (on && !row["published"])
            return json({ ok: false, message: "Publish your VendU first." }, 400);
          if (on && !isFounderEmail(email)) {
            // No perpetual boost: a boost runs 72h, then a 72h cooldown.
            // Re-boosting during either window does not extend it.
            const lastStart = Date.parse(String(row["boosted_at"] ?? ""));
            if (lastStart && Date.now() - lastStart < BOOST_MS + BOOST_COOLDOWN_MS) {
              const readyAt = new Date(lastStart + BOOST_MS + BOOST_COOLDOWN_MS).toISOString();
              return json(
                { ok: false, message: "Your boost is cooling down.", boostReadyAt: readyAt },
                409,
              );
            }
          }
          const patch = on
            ? { boosted: true, boosted_at: new Date().toISOString() }
            : { boosted: false };
          let update = supabaseAdmin
            .from("vendors")
            .update(patch as never)
            .eq("id", row["id"] as string);
          // Optimistic guard so a double-tap / race cannot mint two boosts:
          // only apply if boosted_at is still what we just read.
          const prevBoostedAt = row["boosted_at"] ? String(row["boosted_at"]) : null;
          update = (
            prevBoostedAt
              ? update.eq("boosted_at" as never, prevBoostedAt as never)
              : update.is("boosted_at" as never, null)
          ) as typeof update;
          const { data: updated, error } = await update.select("id");
          if (error) return json({ ok: false, message: "Could not update boost." }, 500);
          if (!updated?.length)
            return json(
              { ok: false, message: "Boost already changed. Reload and try again." },
              409,
            );
          return json({ ok: true, boosted: on });
        }

        return json({ ok: false, message: "Unknown action." }, 400);
      },
    },
  },
});
