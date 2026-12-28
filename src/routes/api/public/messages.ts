import { createFileRoute } from "@tanstack/react-router";
import {
  isFounderEmail,
  isRemovedEmail,
  isStaffEmail,
  isTesterEmail,
  json,
  normalizeBuild,
  requireStudent,
} from "@/lib/edu-verification.server";
import { ensureProfile, homeDomainFor, str } from "@/lib/vendu-core.server";
import { canonicalDomain } from "@/lib/campus.server";

type Body = Record<string, unknown>;
const MAX_TEXT = 4000;
const MAX_ATTACHMENT = 8 * 1024 * 1024;
const MAX_PAYLOAD = 12_500_000;
const DATA_URL = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([a-z0-9+/=]+)$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const KINDS = ["text", "image", "voice", "gif", "sticker", "file", "location", "contact"];

/* File signatures are raw bytes, so control characters are intended here. */
/* eslint-disable no-control-regex */
/* Only these attachment types may be stored, verified against magic bytes.
   Script-capable types (html/svg/js) are never accepted. */
const ALLOWED_TYPES: Record<string, { ext: string; sig: RegExp[] }> = {
  "image/jpeg": { ext: "jpg", sig: [/^\xFF\xD8\xFF/] },
  "image/png": { ext: "png", sig: [/^\x89PNG\r\n\x1a\n/] },
  "image/gif": { ext: "gif", sig: [/^GIF8[79]a/] },
  "image/webp": { ext: "webp", sig: [/^RIFF.{4}WEBP/s] },
  "image/heic": { ext: "heic", sig: [/^.{4}ftyp(heic|heix|hevc|mif1|msf1)/s] },
  "application/pdf": { ext: "pdf", sig: [/^%PDF-/] },
  "audio/webm": { ext: "webm", sig: [/^\x1aE\xdf\xa3/] },
  "video/webm": { ext: "webm", sig: [/^\x1aE\xdf\xa3/] },
  "audio/ogg": { ext: "ogg", sig: [/^OggS/] },
  "audio/mpeg": { ext: "mp3", sig: [/^(ID3|\xFF[\xFB\xF3\xF2])/] },
  "audio/mp4": { ext: "m4a", sig: [/^.{4}ftyp(M4A |mp42|isom)/s] },
  "audio/m4a": { ext: "m4a", sig: [/^.{4}ftyp(M4A |mp42|isom)/s] },
  "video/mp4": { ext: "mp4", sig: [/^.{4}ftyp(isom|iso2|mp41|mp42|avc1|M4V )/s] },
  "text/plain": { ext: "txt", sig: [/^/] },
  "text/csv": { ext: "csv", sig: [/^/] },
  "application/rtf": { ext: "rtf", sig: [/^\{\\rtf/] },
  "application/zip": { ext: "zip", sig: [/^PK\x03\x04/] },
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": {
    ext: "docx",
    sig: [/^PK\x03\x04/],
  },
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": {
    ext: "xlsx",
    sig: [/^PK\x03\x04/],
  },
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": {
    ext: "pptx",
    sig: [/^PK\x03\x04/],
  },
  "application/msword": { ext: "doc", sig: [/^\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1/] },
  "application/vnd.ms-excel": { ext: "xls", sig: [/^\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1/] },
  "application/vnd.ms-powerpoint": { ext: "ppt", sig: [/^\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1/] },
};

/* eslint-enable no-control-regex */

function bytesMatchType(type: string, bytes: Buffer): boolean {
  const spec = ALLOWED_TYPES[type];
  if (!spec) return false;
  if (type === "text/plain" || type === "text/csv") {
    // Plain text must really be text: no NULs, no markup/script payloads.
    const head = bytes.subarray(0, 4096).toString("utf8");
    if (head.includes("\0") || /<\s*(!doctype|html|script|svg|iframe)/i.test(head)) return false;
    return true;
  }
  const head = bytes.subarray(0, 16).toString("binary");
  return spec.sig.some((s) => s.test(head));
}

function safeBaseName(value: unknown) {
  const base = str(value, 80)
    .replace(/\.[a-z0-9]{1,10}$/i, "")
    .replace(/[^a-z0-9._-]+/gi, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  return (base || "attachment").slice(0, 60);
}

/** Display names are always server-derived and allowlisted (accents ok). */
function cleanName(raw: unknown): string {
  const v = String(raw ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 80);
  return /^[\p{L}][\p{L}\p{N} .,'&-]*$/u.test(v) ? v : "Student";
}

/* Best-effort per-instance rate cap. Durable limiting needs a shared store /
   RPC (verification_attempts has no unique constraint and is shared with
   sign-in codes, so it must not be polluted with message traffic). */
const hits = new Map<string, number[]>();
function rateLimited(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > max;
}

/** Strict attachment shape on the way out too, so legacy/raw rows can never
 *  smuggle an external or script URL into a conversation. */
function publicAttachment(raw: unknown, build: string, conversationId: string) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const a = raw as Record<string, unknown>;
  if (typeof a["path"] === "string") {
    const path = a["path"];
    if (
      !new RegExp(`^${build}/${conversationId}/[0-9a-f-]{36}-[a-z0-9._-]+$`, "i").test(path) ||
      path.includes("..")
    )
      return null;
    const type = str(a["type"], 100).toLowerCase();
    if (!ALLOWED_TYPES[type]) return null;
    return {
      path,
      name: `${safeBaseName(a["name"])}.${ALLOWED_TYPES[type]!.ext}`,
      type,
      size: Math.min(Math.max(Number(a["size"]) || 0, 0), MAX_ATTACHMENT),
    };
  }
  if (typeof a["url"] === "string") {
    let u: URL;
    try {
      u = new URL(a["url"]);
    } catch {
      return null;
    }
    const klipy =
      u.protocol === "https:" && (u.hostname === "klipy.com" || u.hostname.endsWith(".klipy.com"));
    const maps =
      u.protocol === "https:" &&
      u.hostname === "maps.google.com" &&
      /^\/\?q=-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(`${u.pathname}${u.search}`);
    if (!klipy && !maps) return null;
    return { url: u.toString(), label: str(a["label"], 100) || (maps ? "Open map" : "GIF") };
  }
  return null;
}

function publicMessage(
  row: Record<string, unknown>,
  build: string,
  conversationId: string,
  viewer: string,
) {
  const mine = String(row["sender_email"] ?? "").toLowerCase() === viewer;
  const kind =
    KINDS.includes(String(row["kind"])) || row["kind"] === "system" ? String(row["kind"]) : "text";
  const isSystem = kind === "system" && !row["sender_email"];
  return {
    id: row["id"],
    // Only the viewer's own address is ever echoed back; the other person
    // is identified by name and the `mine` flag.
    senderEmail: !isSystem && mine ? viewer : null,
    mine: !isSystem && mine,
    senderName: isSystem ? "VendU" : cleanName(row["sender_name"]),
    kind: isSystem ? "system" : kind === "system" ? "text" : kind,
    body: str(row["body"], MAX_TEXT),
    attachment: publicAttachment(row["attachment"], build, conversationId),
    createdAt: row["created_at"],
  };
}

const PAYMENT_APPS: Record<string, string> = {
  cashapp: "Cash App",
  "cash app": "Cash App",
  venmo: "Venmo",
  zelle: "Zelle",
  paypal: "PayPal",
  "apple pay": "Apple Pay",
  cash: "Cash",
};

/** Payment methods are built by the server from the seller's saved record.
 *  Raw URLs and phone-number handles are never released (phone stays private;
 *  a phone-like Zelle handle is shown as the method name only). */
function serverPaymentMethods(payments: unknown): Array<{ app: string; handle?: string }> {
  const out: Array<{ app: string; handle?: string }> = [];
  const push = (appRaw: unknown, handleRaw: unknown) => {
    const app =
      PAYMENT_APPS[
        String(appRaw ?? "")
          .trim()
          .toLowerCase()
      ];
    if (!app || out.some((p) => p.app === app)) return;
    const handle = str(handleRaw, 80);
    if (!handle || app === "Cash") {
      out.push({ app });
      return;
    }
    if (/[:/\\]|javascript|data:/i.test(handle) || /\s/.test(handle)) {
      out.push({ app });
      return;
    }
    if (/^\+?1?[\d().-]{10,}$/.test(handle)) {
      out.push({ app });
      return;
    } // phone-like: name only
    if (!/^[@$]?[\p{L}\p{N}._%+-]+(@[\p{L}\p{N}.-]+\.[a-z]{2,})?$/u.test(handle)) {
      out.push({ app });
      return;
    }
    out.push({ app, handle });
  };
  if (Array.isArray(payments)) {
    for (const p of payments.slice(0, 8)) {
      if (typeof p === "string") push(p, "");
      else if (p && typeof p === "object")
        push((p as Record<string, unknown>)["app"], (p as Record<string, unknown>)["handle"]);
    }
  } else if (payments && typeof payments === "object") {
    for (const [k, v] of Object.entries(payments as Record<string, unknown>).slice(0, 8))
      if (v) push(k, v);
  }
  return out.slice(0, 6);
}

/** Buyer sees method names only until the SELLER confirms the meet-up.
 *  Buyer marking "met" alone never releases handles. */
function maskTransaction(row: Record<string, unknown>, viewer: string) {
  const tx = { ...row };
  const methods = serverPaymentMethods(
    Array.isArray(row["payment_methods"])
      ? (row["payment_methods"] as unknown[]).map((p) =>
          p && typeof p === "object"
            ? {
                app: (p as Record<string, unknown>)["app"],
                handle: (p as Record<string, unknown>)["handle"],
              }
            : p,
        )
      : [],
  );
  const viewerIsBuyer = String(row["buyer_email"] ?? "").toLowerCase() === viewer;
  const viewerIsSeller = String(row["seller_email"] ?? "").toLowerCase() === viewer;
  // The other person's address never leaves the server.
  tx["buyer_email"] = viewerIsBuyer ? viewer : null;
  tx["seller_email"] = viewerIsSeller ? viewer : null;
  tx["role"] = viewerIsSeller ? "seller" : "buyer";
  tx["payment_methods"] =
    viewerIsBuyer && !row["seller_met_at"] ? methods.map((p) => ({ app: p.app })) : methods;
  tx["seller_name"] = cleanName(row["seller_name"]);
  tx["buyer_name"] = cleanName(row["buyer_name"]);
  tx["title"] = str(row["title"], 160);
  return tx;
}

export const Route = createFileRoute("/api/public/messages")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const auth = await requireStudent(request);
        if ("response" in auth) return auth.response;
        const email = auth.email.toLowerCase();
        if (Number(request.headers.get("content-length") ?? 0) > MAX_PAYLOAD) {
          return json({ ok: false, message: "That message is too large." }, 413);
        }
        let raw: Body;
        try {
          raw = (await request.json()) as Body;
        } catch {
          return json({ ok: false, message: "Bad request." }, 400);
        }
        if (!raw || typeof raw !== "object" || Array.isArray(raw))
          return json({ ok: false, message: "Bad request." }, 400);
        const action = str(raw["action"], 32);
        const build = normalizeBuild(raw["build"], request);
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

        async function serverNameFor(who: string): Promise<string> {
          const [{ data: profile }, { data: vendor }] = await Promise.all([
            supabaseAdmin.from("profiles").select("display_name").eq("email", who).maybeSingle(),
            supabaseAdmin
              .from("vendors")
              .select("shop_name")
              .eq("owner_email", who)
              .eq("build", build)
              .eq("published", true)
              .maybeSingle(),
          ]);
          const fromProfile = cleanName(profile?.display_name);
          return fromProfile !== "Student" ? fromProfile : cleanName(vendor?.shop_name);
        }

        /** Peer must be an existing verified student in the caller's audience:
         *  same home campus, or a published post/storefront/booking that
         *  actually reaches the caller. Banned/moderated/tester/founder peers
         *  are refused with one generic message. (No user-to-user block table
         *  exists in the schema yet; moderation_blocks is enforced here.) */
        async function peerAllowed(peer: string, existingConversation = false): Promise<boolean> {
          if (!EMAIL.test(peer) || peer.includes("..") || peer === email) return false;
          if (isFounderEmail(peer) || isTesterEmail(peer)) return false;
          if (isRemovedEmail(peer) || (!peer.endsWith(".edu") && !isStaffEmail(peer))) return false;
          const { data: student } = await supabaseAdmin
            .from("students")
            .select("email,tier,school_domain")
            .eq("email", peer)
            .maybeSingle();
          if (!student || student.tier === "banned") return false;
          const { data: bannedRow } = await supabaseAdmin
            .from("students")
            .select("banned_at" as never)
            .eq("email", peer)
            .maybeSingle();
          if (bannedRow && (bannedRow as unknown as Record<string, unknown>)["banned_at"])
            return false;
          const { data: mod } = await supabaseAdmin
            .from("moderation_blocks")
            .select("action")
            .eq("kind", "profile")
            .eq("target_id", peer)
            .eq("build", build)
            .limit(1);
          if (mod?.length) return false;

          if (existingConversation) return true; // audience was checked at open; banned/moderated above still apply
          const [myDomain, peerDomain] = await Promise.all([
            homeDomainFor(email),
            homeDomainFor(peer),
          ]);
          if (myDomain && peerDomain && canonicalDomain(myDomain) === canonicalDomain(peerDomain))
            return true;
          if (!myDomain) return false;
          const [{ data: posts }, { data: vendors }, { data: bookingsOut }, { data: bookingsIn }] =
            await Promise.all([
              supabaseAdmin
                .from("posts")
                .select("campus_domain,audience_all,audience_domains")
                .eq("author_email", peer)
                .eq("build", build)
                .limit(20),
              supabaseAdmin
                .from("vendors")
                .select("campus_domain")
                .eq("owner_email", peer)
                .eq("build", build)
                .eq("published", true)
                .limit(5),
              supabaseAdmin
                .from("bookings")
                .select("id")
                .eq("build", build)
                .eq("student_email", email)
                .eq("vendor_email", peer)
                .limit(1),
              supabaseAdmin
                .from("bookings")
                .select("id")
                .eq("build", build)
                .eq("student_email", peer)
                .eq("vendor_email", email)
                .limit(1),
            ]);
          if (bookingsOut?.length || bookingsIn?.length) return true;
          const { data: peerVendorRows } = await supabaseAdmin
            .from("vendors")
            .select("id")
            .eq("owner_email", peer)
            .eq("build", build)
            .limit(5);
          const peerVendorIds = (peerVendorRows ?? []).map((v) => String(v.id));
          if (peerVendorIds.length) {
            const { data: bookedWithPeer } = await supabaseAdmin
              .from("bookings")
              .select("id")
              .eq("build", build)
              .eq("student_email", email)
              .in("vendor_id", peerVendorIds)
              .limit(1);
            if (bookedWithPeer?.length) return true;
          }
          if (
            (vendors ?? []).some(
              (v) => canonicalDomain(String(v.campus_domain)) === canonicalDomain(myDomain),
            )
          )
            return true;
          return (posts ?? []).some(
            (p) =>
              p.audience_all === true ||
              canonicalDomain(String(p.campus_domain)) === canonicalDomain(myDomain) ||
              (Array.isArray(p.audience_domains) &&
                p.audience_domains.some(
                  (d: string) => canonicalDomain(d) === canonicalDomain(myDomain),
                )),
          );
        }

        async function ownedConversation(id: string) {
          if (!UUID.test(id)) return null;
          const { data } = await supabaseAdmin
            .from("conversations")
            .select("*")
            .eq("id", id)
            .eq("build", build)
            .maybeSingle();
          if (!data) return null;
          const row = data as Record<string, unknown>;
          const a = String(row["participant_a_email"] ?? "").toLowerCase();
          const b = String(row["participant_b_email"] ?? "").toLowerCase();
          return a === email || b === email ? row : null;
        }

        async function shapeConversation(c: Record<string, unknown>, hiddenAt?: string) {
          const id = String(c["id"]);
          const peerEmail = String(
            String(c["participant_a_email"]).toLowerCase() === email
              ? c["participant_b_email"]
              : c["participant_a_email"],
          ).toLowerCase();
          const [
            { data: messages },
            { data: transactions },
            { data: read },
            { data: peerVendor },
            peerName,
            { data: peerProfile },
          ] = await Promise.all([
            supabaseAdmin
              .from("conversation_messages")
              .select("*")
              .eq("conversation_id", id)
              .order("created_at", { ascending: false })
              .limit(200),
            supabaseAdmin
              .from("message_transactions")
              .select("*")
              .eq("conversation_id", id)
              .order("created_at", { ascending: true })
              .limit(50),
            supabaseAdmin
              .from("conversation_reads")
              .select("read_at")
              .eq("conversation_id", id)
              .eq("reader_email", email)
              .maybeSingle(),
            supabaseAdmin
              .from("vendors")
              .select("accent_color,avatar_url")
              .eq("owner_email", peerEmail)
              .eq("build", build)
              .eq("published", true)
              .maybeSingle(),
            serverNameFor(peerEmail),
            supabaseAdmin.from("profiles").select("id").eq("email", peerEmail).maybeSingle(),
          ]);
          const readAt = Date.parse(String(read?.read_at ?? "")) || 0;
          const hiddenTime = Date.parse(hiddenAt ?? "") || 0;
          const visible = [...(messages ?? [])]
            .reverse()
            .filter((m) => Date.parse(String(m.created_at)) > hiddenTime);
          const avatar =
            typeof peerVendor?.avatar_url === "string" && /^https:\/\//i.test(peerVendor.avatar_url)
              ? peerVendor.avatar_url
              : null;
          return {
            id,
            name: peerName,
            // Opaque profile id; the other person's email stays on the server.
            peerId: peerProfile?.id ? String(peerProfile.id) : null,
            color: /^#[0-9a-f]{6}$/i.test(String(peerVendor?.accent_color ?? ""))
              ? peerVendor!.accent_color
              : null,
            avatar,
            updatedAt: c["updated_at"],
            unread: visible.filter(
              (m) =>
                String(m.sender_email ?? "").toLowerCase() !== email &&
                Date.parse(String(m.created_at)) > readAt,
            ).length,
            messages: visible.map((m) => publicMessage(m as Record<string, unknown>, build, id, email)),
            transactions: (transactions ?? [])
              .filter((tx) => Date.parse(String(tx.created_at)) > hiddenTime)
              .map((tx) => maskTransaction(tx as Record<string, unknown>, email)),
          };
        }

        if (action === "gifSearch") {
          if (rateLimited(`${email}:gif`, 30, 60_000))
            return json({ ok: false, message: "Too many GIF searches. Wait a moment." }, 429);
          const query = str(raw["query"], 80);
          const lovableApiKey = process.env["LOVABLE_API_KEY"];
          const klipyApiKey = process.env["KLIPY_API_KEY"];
          if (!lovableApiKey || !klipyApiKey)
            return json({ ok: false, message: "GIF search is unavailable right now." }, 503);
          const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(email));
          const customerId = [...new Uint8Array(digest)]
            .map((b) => b.toString(16).padStart(2, "0"))
            .join("")
            .slice(0, 32);
          const params = new URLSearchParams({ customer_id: customerId, per_page: "24" });
          if (query) params.set("q", query);
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 8000);
          let response: Response;
          try {
            response = await fetch(
              `https://connector-gateway.lovable.dev/klipy/gifs/${query ? "search" : "trending"}?${params}`,
              {
                headers: {
                  Authorization: `Bearer ${lovableApiKey}`,
                  "X-Connection-Api-Key": klipyApiKey,
                },
                signal: ctrl.signal,
                redirect: "error",
              },
            );
          } catch {
            return json({ ok: false, message: "GIF search could not load. Try again." }, 502);
          } finally {
            clearTimeout(timer);
          }
          if (!response.ok)
            return json({ ok: false, message: "GIF search could not load. Try again." }, 502);
          const result = (await response.json().catch(() => null)) as {
            result?: boolean;
            data?: { data?: Record<string, unknown>[] };
          } | null;
          if (!result?.result)
            return json({ ok: false, message: "GIF search could not load. Try again." }, 502);
          const gifs = (result.data?.data ?? []).slice(0, 24).flatMap((item) => {
            const file = item["file"] as
              | Record<string, Record<string, { url?: string; width?: number; height?: number }>>
              | undefined;
            if (!file) return [];
            let media: { url?: string; width?: number; height?: number } | undefined;
            for (const variant of [
              file["md"],
              file["sm"],
              file["xs"],
              file["hd"],
              ...Object.values(file),
            ]) {
              media = variant?.["webp"] ?? variant?.["gif"] ?? variant?.["mp4"];
              if (media?.url) break;
            }
            if (!media?.url) return [];
            let u: URL;
            try {
              u = new URL(media.url);
            } catch {
              return [];
            }
            if (
              u.protocol !== "https:" ||
              !(u.hostname === "klipy.com" || u.hostname.endsWith(".klipy.com"))
            )
              return [];
            const dim = (n: unknown) =>
              Number.isFinite(Number(n))
                ? Math.min(Math.max(Math.round(Number(n)), 1), 2000)
                : null;
            return [
              {
                id: str(item["id"], 80) || u.toString(),
                title: str(item["title"], 100) || "GIF",
                url: u.toString(),
                width: dim(media.width),
                height: dim(media.height),
              },
            ];
          });
          return json({ ok: true, gifs });
        }

        if (action === "list") {
          if (rateLimited(`${email}:list`, 60, 60_000))
            return json({ ok: false, message: "Too many requests. Wait a moment." }, 429);
          /* Materialize due reminders idempotently (conditional claim). */
          const dueNow = new Date().toISOString();
          const dueQuery = (col: string) =>
            supabaseAdmin
              .from("message_transactions")
              .select("*")
              .eq("build", build)
              .eq(col, email)
              .lte("meetup_available_at", dueNow)
              .is("reminder_sent_at", null)
              .limit(25);
          const [{ data: dueSeller }, { data: dueBuyer }] = await Promise.all([
            dueQuery("seller_email"),
            dueQuery("buyer_email"),
          ]);
          const due = [
            ...new Map(
              [...(dueSeller ?? []), ...(dueBuyer ?? [])].map((tx) => [tx.id, tx]),
            ).values(),
          ].slice(0, 25);
          for (const tx of due) {
            const reminder = `Your ${tx.kind === "booking" ? "appointment" : "meet-up"} for ${str(tx.title, 120)} is ready. Open the message to confirm when you are together.`;
            const at = new Date().toISOString();
            const { data: claimed } = await supabaseAdmin
              .from("message_transactions")
              .update({ reminder_sent_at: at })
              .eq("id", tx.id)
              .is("reminder_sent_at", null)
              .select("id")
              .maybeSingle();
            if (claimed) {
              const { error: msgError } = await supabaseAdmin.from("conversation_messages").insert({
                conversation_id: tx.conversation_id,
                build,
                sender_email: null,
                sender_name: "VendU",
                kind: "system",
                body: reminder,
              });
              if (msgError) console.error("reminder message insert failed");
              await supabaseAdmin.from("message_notifications").insert([
                {
                  recipient_email: tx.buyer_email,
                  conversation_id: tx.conversation_id,
                  transaction_id: tx.id,
                  build,
                  kind: "meetup",
                  message: reminder,
                },
                {
                  recipient_email: tx.seller_email,
                  conversation_id: tx.conversation_id,
                  transaction_id: tx.id,
                  build,
                  kind: "meetup",
                  message: reminder,
                },
              ]);
            }
          }
          const convQuery = (col: string) =>
            supabaseAdmin
              .from("conversations")
              .select("*")
              .eq("build", build)
              .eq(col, email)
              .order("updated_at", { ascending: false })
              .limit(50);
          const [{ data: convA, error: convErrorA }, { data: convB, error: convErrorB }] =
            await Promise.all([convQuery("participant_a_email"), convQuery("participant_b_email")]);
          if (convErrorA || convErrorB)
            return json({ ok: false, message: "Messages could not load. Try again." }, 500);
          const rows = [
            ...new Map([...(convA ?? []), ...(convB ?? [])].map((c) => [String(c.id), c])).values(),
          ]
            .sort((x, y) => String(y.updated_at).localeCompare(String(x.updated_at)))
            .slice(0, 50);
          const { data: hides } = await supabaseAdmin
            .from("conversation_hides")
            .select("conversation_id,hidden_at")
            .eq("user_email", email)
            .eq("build", build)
            .limit(200);
          const hiddenBy = new Map(
            (hides ?? []).map((h) => [String(h.conversation_id), String(h.hidden_at)]),
          );
          const shaped = await Promise.all(
            rows.map((c) =>
              shapeConversation(c as Record<string, unknown>, hiddenBy.get(String(c.id))),
            ),
          );
          const conversations = shaped.filter((c) => !hiddenBy.has(c.id) || c.messages.length > 0);
          const hiddenConversationIds = shaped
            .filter((c) => hiddenBy.has(c.id) && c.messages.length === 0)
            .map((c) => c.id);
          const { data: notifications } = await supabaseAdmin
            .from("message_notifications")
            .select("*")
            .eq("recipient_email", email)
            .eq("build", build)
            .order("created_at", { ascending: false })
            .limit(50);
          return json({
            ok: true,
            conversations,
            hiddenConversationIds,
            notifications: (notifications ?? []).map((n) => ({
              ...n,
              message: str(n.message, 300),
            })),
          });
        }

        if (action === "open") {
          if (rateLimited(`${email}:open`, 60, 60 * 60_000))
            return json(
              { ok: false, message: "Too many new conversations. Try again later." },
              429,
            );
          /* The browser names the other person by opaque profile id. An
             address is still accepted for older app versions. */
          let peerEmail = str(raw["peerEmail"], 254).toLowerCase();
          const peerId = str(raw["peerId"], 64);
          if (UUID.test(peerId)) {
            const { data: peerRow } = await supabaseAdmin
              .from("profiles")
              .select("email")
              .eq("id", peerId)
              .maybeSingle();
            peerEmail = String(peerRow?.email ?? "").toLowerCase();
          }
          const [a, b] = [email, peerEmail].sort() as [string, string];
          const { data: existing } = EMAIL.test(peerEmail)
            ? await supabaseAdmin
                .from("conversations")
                .select("*")
                .eq("build", build)
                .eq("participant_a_email", a)
                .eq("participant_b_email", b)
                .maybeSingle()
            : { data: null };
          if (!(await peerAllowed(peerEmail, !!existing)))
            return json({ ok: false, message: "That person cannot be messaged." }, 403);
          let conversation = existing as Record<string, unknown> | null;
          if (!conversation) {
            const [myName, peerName] = await Promise.all([
              serverNameFor(email),
              serverNameFor(peerEmail),
            ]);
            const names: Record<string, string> = { [email]: myName, [peerEmail]: peerName };
            const { data, error } = await supabaseAdmin
              .from("conversations")
              .insert({
                build,
                participant_a_email: a,
                participant_b_email: b,
                participant_a_name: names[a] ?? "Student",
                participant_b_name: names[b] ?? "Student",
              })
              .select("*")
              .maybeSingle();
            if (error || !data) {
              // Lost a create race: the row now exists; never overwrite it.
              const { data: again } = await supabaseAdmin
                .from("conversations")
                .select("*")
                .eq("build", build)
                .eq("participant_a_email", a)
                .eq("participant_b_email", b)
                .maybeSingle();
              conversation = again as Record<string, unknown> | null;
              if (!conversation)
                return json({ ok: false, message: "Could not open that conversation." }, 500);
            } else conversation = data as Record<string, unknown>;
          }
          const { data: hidden } = await supabaseAdmin
            .from("conversation_hides")
            .select("hidden_at")
            .eq("conversation_id", String(conversation["id"]))
            .eq("user_email", email)
            .maybeSingle();
          return json({
            ok: true,
            conversation: await shapeConversation(conversation, hidden?.hidden_at),
          });
        }

        const conversationId = str(raw["conversationId"], 80);
        const conversation = await ownedConversation(conversationId);
        if (!conversation) return json({ ok: false, message: "Conversation not found." }, 404);
        const peer = String(
          String(conversation["participant_a_email"]).toLowerCase() === email
            ? conversation["participant_b_email"]
            : conversation["participant_a_email"],
        ).toLowerCase();

        if (action === "read") {
          const now = new Date().toISOString();
          const { error } = await supabaseAdmin
            .from("conversation_reads")
            .upsert({ conversation_id: conversationId, reader_email: email, read_at: now });
          if (error) return json({ ok: false, message: "Could not mark that read." }, 500);
          await supabaseAdmin
            .from("message_notifications")
            .update({ read_at: now })
            .eq("conversation_id", conversationId)
            .eq("recipient_email", email)
            .is("read_at", null);
          return json({ ok: true });
        }

        if (action === "hide") {
          const hiddenAt = new Date().toISOString();
          const { error } = await supabaseAdmin
            .from("conversation_hides")
            .upsert(
              { conversation_id: conversationId, user_email: email, build, hidden_at: hiddenAt },
              { onConflict: "conversation_id,user_email" },
            );
          if (error)
            return json({ ok: false, message: "Could not remove that conversation." }, 500);
          await supabaseAdmin
            .from("message_notifications")
            .update({ read_at: hiddenAt })
            .eq("conversation_id", conversationId)
            .eq("recipient_email", email)
            .is("read_at", null);
          return json({ ok: true });
        }

        if (action === "send") {
          if (rateLimited(`${email}:send`, 60, 60_000))
            return json({ ok: false, message: "Sending too fast. Wait a moment." }, 429);
          if (!(await peerAllowed(peer, true)))
            return json({ ok: false, message: "That person cannot be messaged." }, 403);
          const kindRaw = str(raw["kind"], 20) || "text";
          if (!KINDS.includes(kindRaw))
            return json({ ok: false, message: "That message type is not supported." }, 400);
          if (typeof raw["body"] === "string" && raw["body"].length > MAX_TEXT) {
            return json({ ok: false, message: "That message is too long." }, 413);
          }
          let body = str(raw["body"], MAX_TEXT);
          let kind = kindRaw;
          let attachment: Record<string, unknown> | null = null;
          const hasAttachment = raw["attachment"] !== undefined && raw["attachment"] !== null;
          const dataUrl = typeof raw["dataUrl"] === "string" ? raw["dataUrl"] : "";

          if (dataUrl) {
            if (hasAttachment)
              return json({ ok: false, message: "Send one attachment at a time." }, 400);
            if (dataUrl.length > 11_200_000)
              return json({ ok: false, message: "Attachments must be 8 MB or smaller." }, 413);
            const hit = dataUrl.match(DATA_URL);
            if (!hit)
              return json({ ok: false, message: "That attachment format is not supported." }, 400);
            const mime = hit[1]!.toLowerCase();
            if (!ALLOWED_TYPES[mime]) {
              return json(
                {
                  ok: false,
                  message:
                    "That file type can't be sent. You can share photos, voice notes, PDFs, text files, documents (Word, Excel, PowerPoint) and zip files.",
                },
                415,
              );
            }
            const bytes = Buffer.from(hit[2]!, "base64");
            if (!bytes.length || bytes.length > MAX_ATTACHMENT)
              return json({ ok: false, message: "Attachments must be 8 MB or smaller." }, 413);
            if (!bytesMatchType(mime, bytes)) {
              return json(
                {
                  ok: false,
                  message:
                    "That file type can't be sent. You can share photos, voice notes, PDFs, text files, documents (Word, Excel, PowerPoint) and zip files.",
                },
                415,
              );
            }
            const since = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
            const { data: recentAttachments } = await supabaseAdmin
              .from("conversation_messages")
              .select("id")
              .eq("sender_email", email)
              .gte("created_at", since)
              .not("attachment", "is", null)
              .limit(51);
            if ((recentAttachments?.length ?? 0) >= 50) {
              return json({ ok: false, message: "Attachment limit reached for today." }, 429);
            }
            kind = mime.startsWith("image/")
              ? "image"
              : mime.startsWith("audio/")
                ? "voice"
                : "file";
            const name = `${safeBaseName(raw["fileName"])}.${ALLOWED_TYPES[mime]!.ext}`;
            const objectPath = `${build}/${conversationId}/${crypto.randomUUID()}-${name}`;
            const { error } = await supabaseAdmin.storage
              .from("message-attachments")
              .upload(objectPath, bytes, { contentType: mime, upsert: false });
            if (error)
              return json({ ok: false, message: "Could not upload that attachment." }, 500);
            attachment = { path: objectPath, name, type: mime, size: bytes.length };
          } else if (kind === "gif" || kind === "sticker") {
            const a = (raw["attachment"] ?? {}) as Record<string, unknown>;
            if (Object.keys(a).some((k) => !["url", "label"].includes(k))) {
              return json({ ok: false, message: "That GIF is not available." }, 400);
            }
            let u: URL;
            try {
              u = new URL(String(a["url"] ?? ""));
            } catch {
              return json({ ok: false, message: "That GIF is not available." }, 400);
            }
            if (
              u.protocol !== "https:" ||
              !(u.hostname === "klipy.com" || u.hostname.endsWith(".klipy.com"))
            ) {
              return json({ ok: false, message: "That GIF source is not supported." }, 400);
            }
            attachment = { url: u.toString(), label: str(a["label"], 100) || "GIF" };
          } else if (kind === "location") {
            const a = (raw["attachment"] ?? {}) as Record<string, unknown>;
            const m = /^https:\/\/maps\.google\.com\/\?q=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(
              String(a["url"] ?? ""),
            );
            if (!m || Math.abs(Number(m[1])) > 90 || Math.abs(Number(m[2])) > 180) {
              return json({ ok: false, message: "That location could not be shared." }, 400);
            }
            attachment = {
              url: `https://maps.google.com/?q=${Number(m[1])},${Number(m[2])}`,
              label: "Open map",
            };
            body = "Shared location";
          } else if (hasAttachment) {
            // text/contact carry no stored attachment object (contact details
            // the sender typed live in the body they chose to send).
            if (kind !== "contact")
              return json({ ok: false, message: "That attachment is not supported." }, 400);
          }
          if (!body && !attachment)
            return json({ ok: false, message: "Write a message or add an attachment." }, 400);
          const profile = await ensureProfile(email);
          const senderName = cleanName(profile?.["display_name"]);
          const { data, error } = await supabaseAdmin
            .from("conversation_messages")
            .insert({
              conversation_id: conversationId,
              build,
              sender_email: email,
              sender_name: senderName,
              kind,
              body: body || null,
              attachment: attachment as never,
            })
            .select("*")
            .single();
          if (error || !data)
            return json({ ok: false, message: "Could not send that message." }, 500);
          await Promise.all([
            supabaseAdmin
              .from("conversations")
              .update({ updated_at: new Date().toISOString() })
              .eq("id", conversationId),
            supabaseAdmin.from("message_notifications").insert({
              recipient_email: peer,
              conversation_id: conversationId,
              build,
              kind: "message",
              message: `${senderName}: ${str(body, 120) || "Sent an attachment"}`,
            }),
          ]);
          return json({
            ok: true,
            message: publicMessage(data as Record<string, unknown>, build, conversationId, email),
          });
        }

        /* The file itself is sent only to a signed-in participant, on every
           open. No shareable link is ever issued, so access ends the moment an
           account is banned or removed. */
        if (action === "attachmentFile") {
          if (rateLimited(`${email}:attachment`, 60, 60_000))
            return json({ ok: false, message: "Too many requests. Wait a moment." }, 429);
          const path = str(raw["path"], 500);
          if (
            !new RegExp(`^${build}/${conversationId}/[0-9a-f-]{36}-[a-z0-9._-]+$`, "i").test(
              path,
            ) ||
            path.includes("..")
          ) {
            return json({ ok: false, message: "Attachment not found." }, 404);
          }
          const { data: ref, error: refError } = await supabaseAdmin
            .from("conversation_messages")
            .select("attachment")
            .eq("conversation_id", conversationId)
            .eq("attachment->>path", path)
            .limit(1);
          const meta = publicAttachment(ref?.[0]?.attachment, build, conversationId);
          const fileType = meta && "path" in meta ? String(meta.type ?? "") : "";
          const fileName = meta && "path" in meta ? String(meta.name ?? "") : "";
          if (refError || !fileType || !fileName)
            return json({ ok: false, message: "Attachment not found." }, 404);
          const { data: file, error } = await supabaseAdmin.storage
            .from("message-attachments")
            .download(path);
          if (error || !file) return json({ ok: false, message: "Attachment not found." }, 404);
          return new Response(await file.arrayBuffer(), {
            headers: {
              "Content-Type": fileType,
              "Content-Disposition": `attachment; filename="${fileName.replace(/[^\w.\- ]/g, "_")}"`,
              "X-Content-Type-Options": "nosniff",
              "Cache-Control": "no-store, private",
            },
          });
        }

        if (action === "createTransaction") {
          if (rateLimited(`${email}:tx`, 30, 60 * 60_000))
            return json({ ok: false, message: "Too many transactions. Try again later." }, 429);
          const referenceId = str(raw["referenceId"], 120);
          /* Seller, title, time, and payment methods all come from the stored
             booking/post and the seller's saved record — never the request.
             A transaction is created once and never overwritten. */
          let sellerEmail = "",
            title = "",
            kind = "",
            appointmentAt: string | null = null;
          let payments: unknown = null;
          const bookingRef = /^booking-([0-9a-f-]{36})-(\d{10,16})$/i.exec(referenceId);
          if (bookingRef) {
            kind = "booking";
            const vendorId = bookingRef[1]!;
            const { data: vendor } = await supabaseAdmin
              .from("vendors")
              .select("owner_email,shop_name,payments,published")
              .eq("id", vendorId)
              .eq("build", build)
              .maybeSingle();
            if (!vendor)
              return json({ ok: false, message: "We could not confirm that booking." }, 403);
            sellerEmail = String(vendor.owner_email).toLowerCase();
            const buyerEmail = sellerEmail === email ? peer : email;
            if (sellerEmail !== email && sellerEmail !== peer)
              return json({ ok: false, message: "We could not confirm who is selling here." }, 403);
            const { data: bookings } = await supabaseAdmin
              .from("bookings")
              .select("service,appointment_at,status,student_email,vendor_email")
              .eq("vendor_id", vendorId)
              .eq("build", build)
              .eq("student_email", buyerEmail)
              .order("created_at", { ascending: false })
              .limit(10);
            const wanted = Number(bookingRef[2]);
            const booking = (bookings ?? []).find(
              (b) => !/cancel|declin/i.test(String(b.status ?? "")),
            );
            if (!booking)
              return json({ ok: false, message: "We could not confirm that booking." }, 403);
            /* The booking writer does not populate appointment_at yet, so the
               stored time wins when present and the reference time is only a
               sanity-checked fallback for meet-up timing (payment release is
               still gated on seller confirmation, never on this clock). */
            const storedMs = Date.parse(String(booking.appointment_at ?? ""));
            const apptMs = Number.isFinite(storedMs) ? storedMs : wanted;
            if (
              !Number.isFinite(apptMs) ||
              apptMs < Date.now() - 24 * 60 * 60_000 ||
              apptMs > Date.now() + 366 * 24 * 60 * 60_000
            ) {
              return json({ ok: false, message: "We could not confirm that booking time." }, 403);
            }
            appointmentAt = new Date(apptMs).toISOString();
            title = `${str(booking.service, 80) || "Appointment"} — ${appointmentAt.slice(0, 10)}`;
            payments = vendor.payments;
          } else if (UUID.test(referenceId)) {
            kind = "market";
            const { data: post } = await supabaseAdmin
              .from("posts")
              .select("author_email,title,build,campus_domain,audience_all,audience_domains,sold")
              .eq("id", referenceId)
              .eq("build", build)
              .maybeSingle();
            if (!post)
              return json({ ok: false, message: "We could not confirm that listing." }, 403);
            sellerEmail = String(post.author_email).toLowerCase();
            if (sellerEmail !== email && sellerEmail !== peer)
              return json({ ok: false, message: "We could not confirm who is selling here." }, 403);
            title = str(post.title, 160) || "Marketplace item";
            const [{ data: sellerVendor }, { data: sellerProfile }] = await Promise.all([
              supabaseAdmin
                .from("vendors")
                .select("payments")
                .eq("owner_email", sellerEmail)
                .eq("build", build)
                .maybeSingle(),
              supabaseAdmin
                .from("profiles")
                .select("payments")
                .eq("email", sellerEmail)
                .maybeSingle(),
            ]);
            payments = sellerVendor?.payments ?? sellerProfile?.payments ?? null;
          } else {
            return json({ ok: false, message: "Missing transaction details." }, 400);
          }
          const buyerEmail = sellerEmail === email ? peer : email;
          if (buyerEmail === sellerEmail)
            return json({ ok: false, message: "You cannot buy from yourself." }, 400);

          const { data: existing } = await supabaseAdmin
            .from("message_transactions")
            .select("*")
            .eq("build", build)
            .eq("kind", kind)
            .eq("reference_id", referenceId)
            .eq("buyer_email", buyerEmail)
            .maybeSingle();
          if (existing) {
            if (
              String(existing.conversation_id) !== conversationId ||
              String(existing.seller_email).toLowerCase() !== sellerEmail
            ) {
              return json({ ok: false, message: "That transaction already exists." }, 409);
            }
            return json({
              ok: true,
              transaction: maskTransaction(existing as Record<string, unknown>, email),
            });
          }
          const [sellerName, buyerName] = await Promise.all([
            serverNameFor(sellerEmail),
            serverNameFor(buyerEmail),
          ]);
          const meetupAt = appointmentAt
            ? new Date(Date.parse(appointmentAt) - 15 * 60_000).toISOString()
            : new Date().toISOString();
          const { data, error } = await supabaseAdmin
            .from("message_transactions")
            .insert({
              conversation_id: conversationId,
              build,
              kind,
              reference_id: referenceId,
              title,
              seller_email: sellerEmail,
              buyer_email: buyerEmail,
              seller_name: sellerName,
              buyer_name: buyerName,
              payment_methods: serverPaymentMethods(payments),
              appointment_at: appointmentAt,
              meetup_available_at: meetupAt,
            })
            .select("*")
            .maybeSingle();
          if (error || !data) {
            const { data: again } = await supabaseAdmin
              .from("message_transactions")
              .select("*")
              .eq("build", build)
              .eq("kind", kind)
              .eq("reference_id", referenceId)
              .eq("buyer_email", buyerEmail)
              .maybeSingle();
            if (again && String(again.conversation_id) === conversationId) {
              return json({
                ok: true,
                transaction: maskTransaction(again as Record<string, unknown>, email),
              });
            }
            return json({ ok: false, message: "Could not add that transaction." }, 500);
          }
          const { error: sysError } = await supabaseAdmin.from("conversation_messages").insert({
            conversation_id: conversationId,
            build,
            sender_email: null,
            sender_name: "VendU",
            kind: "system",
            body: `${kind === "booking" ? "Booking" : "Transaction"}: ${title}`,
          });
          if (sysError) console.error("transaction system message insert failed");
          return json({
            ok: true,
            transaction: maskTransaction(data as Record<string, unknown>, email),
          });
        }

        if (action === "transactionAction") {
          if (rateLimited(`${email}:txAction`, 60, 60_000))
            return json({ ok: false, message: "Too many requests. Wait a moment." }, 429);
          const transactionId = str(raw["transactionId"], 80);
          const event = str(raw["event"], 24);
          if (!UUID.test(transactionId))
            return json({ ok: false, message: "Transaction not found." }, 404);
          const { data: tx } = await supabaseAdmin
            .from("message_transactions")
            .select("*")
            .eq("id", transactionId)
            .eq("conversation_id", conversationId)
            .eq("build", build)
            .maybeSingle();
          if (
            !tx ||
            ![String(tx.seller_email).toLowerCase(), String(tx.buyer_email).toLowerCase()].includes(
              email,
            )
          ) {
            return json({ ok: false, message: "Transaction not found." }, 404);
          }
          const seller = String(tx.seller_email).toLowerCase() === email;
          const meetupOpen =
            !tx.meetup_available_at || Date.parse(tx.meetup_available_at) <= Date.now();
          let column = "",
            note = "";
          if (event === "met") {
            if (!meetupOpen)
              return json(
                {
                  ok: false,
                  message: "Meet-up confirmation opens 15 minutes before the appointment.",
                },
                409,
              );
            column = seller ? "seller_met_at" : "buyer_met_at";
            note = `${seller ? "Seller" : "Buyer"} confirmed they are at the meet-up.`;
          } else if (event === "paid") {
            if (!meetupOpen)
              return json(
                {
                  ok: false,
                  message: "Meet-up confirmation opens 15 minutes before the appointment.",
                },
                409,
              );
            if (!tx.seller_met_at || !tx.buyer_met_at) {
              return json(
                { ok: false, message: "Both people confirm the meet-up before payment." },
                409,
              );
            }
            column = seller ? "seller_paid_at" : "buyer_paid_at";
            note = seller
              ? "Seller confirmed the payment arrived."
              : "Buyer marked the payment as sent.";
          } else if (event === "notYet") {
            if (!seller)
              return json(
                { ok: false, message: "Only the seller can mark payment not received." },
                403,
              );
            if (!tx.buyer_paid_at || tx.seller_paid_at)
              return json({ ok: false, message: "That step is not available yet." }, 409);
            column = "payment_not_received_at";
            note = "Seller selected Not yet.";
          } else if (event === "report") {
            column = "reported_at";
            note = "A participant reported this transaction for review.";
          } else return json({ ok: false, message: "Unknown transaction action." }, 400);

          if (tx[column as keyof typeof tx]) {
            return json({
              ok: true,
              transaction: maskTransaction(tx as Record<string, unknown>, email),
            });
          }
          // Conditional update: a double-tap/race can only apply the step once.
          const { data: updated, error } = await supabaseAdmin
            .from("message_transactions")
            .update({ [column]: new Date().toISOString() } as never)
            .eq("id", transactionId)
            .is(column, null)
            .select("*")
            .maybeSingle();
          if (error) return json({ ok: false, message: "Could not update that transaction." }, 500);
          if (!updated) {
            const { data: current } = await supabaseAdmin
              .from("message_transactions")
              .select("*")
              .eq("id", transactionId)
              .maybeSingle();
            return json({
              ok: true,
              transaction: maskTransaction((current ?? tx) as Record<string, unknown>, email),
            });
          }
          const { error: sysError } = await supabaseAdmin.from("conversation_messages").insert({
            conversation_id: conversationId,
            build,
            sender_email: null,
            sender_name: "VendU",
            kind: "system",
            body: note,
          });
          if (sysError) console.error("transaction system message insert failed");
          return json({
            ok: true,
            transaction: maskTransaction(updated as Record<string, unknown>, email),
          });
        }

        return json({ ok: false, message: "Unknown action." }, 400);
      },
    },
  },
});
