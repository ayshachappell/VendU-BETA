import { createFileRoute } from "@tanstack/react-router";
import { isFounderEmail, json, normalizeBuild, requireStudent } from "@/lib/edu-verification.server";
import {
  cleanUrl,
  homeDomainFor,
  ensureProfile,
  qualifyReferralFor,
  safeDomain,
  str,
} from "@/lib/vendu-core.server";

type Body = Record<string, unknown>;

/** Optional vendor pickup coordinate — stored only when the vendor shares it. */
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

/** Founder photo links: plain http(s) URLs only. */
function safeLink(raw: unknown): string | null {
  const v = typeof raw === "string" ? raw.trim().slice(0, 600) : "";
  if (!v) return null;
  const withScheme = /^https?:\/\//i.test(v) ? v : `https://${v}`;
  try {
    const u = new URL(withScheme);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}

const BOOST_MS = 72 * 3600 * 1000; // a user boost lasts 72 hours

/** A boost counts while the flag is on and fresh — the Founder's never expires. */
function boostActive(v: Record<string, unknown>): boolean {
  if (!v["boosted"]) return false;
  if (v["founder_page"]) return true;
  const at = Date.parse(String(v["boosted_at"] ?? ""));
  return !!at && Date.now() - at < BOOST_MS;
}

function shapeVendor(  v: Record<string, unknown>,
  services: Record<string, unknown>[],
  photos: Record<string, unknown>[],
  liveByEmail: Map<string, boolean>,
  socialsByEmail: Map<string, Record<string, unknown>>,
) {
  return {
    id: v["id"],
    ownerEmail: v["owner_email"],
    founder: !!v["founder_page"],
    live: liveByEmail.get(String(v["owner_email"] ?? "").toLowerCase()) ?? false,
    campusDomain: v["campus_domain"],
    shopName: v["shop_name"],
    tagline: v["tagline"] ?? "",
    category: v["category"] ?? "",
    accentColor: v["accent_color"] ?? "",
    layout: v["layout"] ?? "window",
    avatarUrl: v["avatar_url"] ?? "",
    badges: v["badges"] ?? [],
    availability: v["availability"] ?? "",
    pickupLabel: v["pickup_label"] ?? "",
    pickupLat: v["pickup_lat"] ?? null,
    pickupLng: v["pickup_lng"] ?? null,
    payments: v["payments"] ?? {},
    socials: socialsByEmail.get(String(v["owner_email"] ?? "").toLowerCase()) ?? {},
    boosted: boostActive(v),
    createdAt: v["created_at"],
    services: services
      .filter((s) => s["vendor_id"] === v["id"])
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
      .map((p) => ({
        id: p["id"],
        url: p["url"],
        caption: p["caption"] ?? "",
        link: p["link_url"] ?? "",
        serviceId: p["service_id"],
      })),
  };
}

/** Real storefronts: published once, visible to everyone on that campus. */
export const Route = createFileRoute("/api/public/vendor")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let raw: Body;
        try {
          raw = (await request.json()) as Body;
        } catch {
          return json({ ok: false, message: "Bad request." }, 400);
        }
        const action = str(raw["action"], 24);
        const build = normalizeBuild(raw["build"]);
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

        async function loadVendors(filter: { domain?: string; id?: string; owner?: string }) {
          let q = supabaseAdmin
            .from("vendors")
            .select("*")
            .eq("build", build)
            .order("boosted", { ascending: false })
            .order("updated_at", { ascending: false })
            .limit(200);
          /* The Founder's page shows at every school. */
          if (filter.domain) q = q.or(`campus_domain.eq.${filter.domain},founder_page.eq.true`);
          if (filter.id) q = q.eq("id", filter.id);
          if (filter.owner) q = q.eq("owner_email", filter.owner);
          if (!filter.owner) q = q.eq("published", true);
          const { data: vendors } = await q;
          const rows = (vendors ?? []) as Record<string, unknown>[];
          if (!rows.length) return [];
          // Lazily clear user boosts that aged past 72h (founder exempt).
          const stale = rows
            .filter((r) => r["boosted"] && !r["founder_page"] && !boostActive(r))
            .map((r) => r["id"] as string);
          if (stale.length) {
            await supabaseAdmin.from("vendors").update({ boosted: false }).in("id", stale);
            for (const r of rows) if (stale.includes(r["id"] as string)) r["boosted"] = false;
          }
          const ids = rows.map((r) => r["id"] as string);
          const [{ data: services }, { data: photos }] = await Promise.all([
            supabaseAdmin
              .from("vendor_services")
              .select("*")
              .in("vendor_id", ids)
              .order("sort_order", { ascending: true }),
            supabaseAdmin
              .from("vendor_photos")
              .select("*")
              .in("vendor_id", ids)
              .order("sort_order", { ascending: true }),
          ]);
          const owners = rows.map((r) => String(r["owner_email"] ?? "").toLowerCase()).filter(Boolean);
          const { data: profiles } = owners.length
            ? await supabaseAdmin.from("profiles").select("email,last_seen_at,socials").in("email", owners)
            : { data: [] };
          const liveByEmail = new Map(
            ((profiles ?? []) as Record<string, unknown>[]).map((p) => [
              String(p["email"] ?? "").toLowerCase(),
              (Date.parse(String(p["last_seen_at"] ?? "")) || 0) > Date.now() - 2 * 60 * 1000,
            ]),
          );
          const socialsByEmail = new Map(
            ((profiles ?? []) as Record<string, unknown>[]).map((p) => [
              String(p["email"] ?? "").toLowerCase(),
              (p["socials"] && typeof p["socials"] === "object" ? p["socials"] : {}) as Record<string, unknown>,
            ]),
          );
          const shaped = rows.map((r) =>
            shapeVendor(
              r,
              (services ?? []) as Record<string, unknown>[],
              (photos ?? []) as Record<string, unknown>[],
              liveByEmail,
              socialsByEmail,
            ),
          );
          // Boosted VendUs first (stable sort keeps updated_at order within each group).
          shaped.sort((a, b) => Number(b.boosted) - Number(a.boosted));
          return shaped;
        }

        if (action === "list") {
          const domain = safeDomain(raw["domain"]);
          if (!domain) return json({ ok: true, vendors: [] });
          return json({ ok: true, vendors: await loadVendors({ domain }) });
        }

        if (action === "get") {
          const id = str(raw["id"], 64);
          if (!id) return json({ ok: false, message: "Missing storefront." }, 400);
          const list = await loadVendors({ id });
          return json({ ok: true, vendor: list[0] ?? null });
        }

        const auth = await requireStudent(request);
        if ("response" in auth) return auth.response;
        const email = auth.email;

        if (action === "mine") {
          const list = await loadVendors({ owner: email });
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
          if (error || !data) return json({ ok: false, message: "Save your storefront first." }, 404);
          return json({ ok: true, vendorName: data.shop_name });
        }

        if (action === "publish") {
          const shopName = str(raw["shopName"], 60);
          if (!shopName) return json({ ok: false, message: "Give your storefront a name." }, 400);
          /* A storefront lives on the owner's own campus, not the one being viewed. */
          const domain = (await homeDomainFor(email)) || safeDomain(raw["campusDomain"]);
          if (!domain) return json({ ok: false, message: "Pick your campus first." }, 400);

          const badges = Array.isArray(raw["badges"])
            ? (raw["badges"] as unknown[]).slice(0, 2).map((b) => str(b, 40))
            : [];
          const payments =
            raw["payments"] && typeof raw["payments"] === "object"
              ? (raw["payments"] as Record<string, unknown>)
              : {};

          const row = {
            owner_email: email,
            build,
            campus_domain: domain,
            shop_name: shopName,
            tagline: str(raw["tagline"], 140) || null,
            category: str(raw["category"], 40) || null,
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
            payments: isFounderEmail(email) ? {} : payments,
            founder_page: isFounderEmail(email),
            published: raw["published"] === undefined ? true : !!raw["published"],
          };

          const { data: saved, error } = await supabaseAdmin
            .from("vendors")
            .upsert(row as never, { onConflict: "owner_email,build" })
            .select("*")
            .maybeSingle();
          if (error || !saved)
            return json({ ok: false, message: "Could not publish your storefront." }, 500);
          const vendorId = saved["id"] as string;

          /* Founder's VendU is always boosted: it rides the Featured rotation
             at every school without needing the top spot. */
          if (isFounderEmail(email)) {
            await supabaseAdmin
              .from("vendors")
              .update({ boosted: true, boosted_at: new Date().toISOString() })
              .eq("id", vendorId);
          }

          if (Array.isArray(raw["services"])) {
            const services = (raw["services"] as ServiceIn[]).slice(0, 30);
            await supabaseAdmin.from("vendor_services").delete().eq("vendor_id", vendorId);
            const rows = services
              .map((s, i) => ({
                vendor_id: vendorId,
                title: str(s.title, 80),
                price_cents: Number.isFinite(Number(s.price))
                  ? Math.max(0, Math.round(Number(s.price) * 100))
                  : null,
                price_label: str(s.priceLabel, 40) || null,
                description: str(s.description, 400) || null,
                promo: str(s.promo, 40) || null,
                promo_ends_at: s.promoEndsAt ? new Date(String(s.promoEndsAt)).toISOString() : null,
                sort_order: i,
              }))
              .filter((s) => s.title);
            if (rows.length) await supabaseAdmin.from("vendor_services").insert(rows);
          }

          if (Array.isArray(raw["photos"])) {
            await supabaseAdmin.from("vendor_photos").delete().eq("vendor_id", vendorId);
            const rows = (raw["photos"] as unknown[])
              .slice(0, 12)
              .map((p, i) => {
                const obj = (p && typeof p === "object" ? p : { url: p }) as Record<string, unknown>;
                return {
                  vendor_id: vendorId,
                  url: cleanUrl(obj["url"], 800000) ?? "",
                  caption: str(obj["caption"], isFounderEmail(email) ? 400 : 120) || null,
                  link_url: isFounderEmail(email) ? safeLink(obj["link"]) : null,
                  sort_order: i,
                };
              })
              .filter((p) => p.url);
            if (rows.length) await supabaseAdmin.from("vendor_photos").insert(rows);
          }

          await ensureProfile(email);
          await supabaseAdmin
            .from("profiles")
            .update({ vendor_mode: true, last_seen_at: new Date().toISOString() })
            .eq("email", email);
          /* Publishing a storefront is what makes an invite count. */
          await qualifyReferralFor(email);

          const list = await loadVendors({ owner: email });
          return json({ ok: true, vendor: list[0] ?? null });
        }

        if (action === "unpublish") {
          await supabaseAdmin
            .from("vendors")
            .update({ published: false })
            .eq("owner_email", email)
            .eq("build", build);
          return json({ ok: true });
        }

        if (action === "boost" || action === "unboost") {
          const on = action === "boost";
          const { data: mine } = await supabaseAdmin
            .from("vendors")
            .select("id")
            .eq("owner_email", email)
            .eq("build", build)
            .maybeSingle();
          if (!mine) return json({ ok: false, message: "Publish your VendU first." }, 400);
          const patch = on
            ? { boosted: true, boosted_at: new Date().toISOString() }
            : { boosted: false };
          const { error } = await supabaseAdmin
            .from("vendors")
            .update(patch as never)
            .eq("id", (mine as Record<string, unknown>)["id"] as string);
          if (error) return json({ ok: false, message: "Could not update boost." }, 500);
          return json({ ok: true, boosted: on });
        }

        return json({ ok: false, message: "Unknown action." }, 400);
      },
    },
  },
});
