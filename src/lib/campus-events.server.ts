/** Server-only: fetch + parse optional official campus event feeds. */

import bundledEventFeeds from "@/data/campus-event-feeds.json";

type BundledFeed = { domain: string; feed_url: string; feed_type: string };

/** Feeds shipped with the app. A campus listed here self-registers on its
 *  first Events-tab visit, so it behaves exactly like a manually configured
 *  feed with zero manual steps. */
function bundledFeedsFor(domain: string): BundledFeed[] {
  const all = bundledEventFeeds as BundledFeed[];
  if (!Array.isArray(all)) return [];
  return all.filter((f) => f && f.domain === domain && f.feed_url);
}

export type CampusEvent = {
  external_id: string;
  title: string;
  starts_at: string;
  ends_at: string | null;
  location: string | null;
  description: string | null;
  link: string | null;
};

/** Event links are shown to students: https only, never script/data schemes. */
export function safeEventLink(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 2000) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" || u.username || u.password) return null;
    return u.toString();
  } catch {
    return null;
  }
}

/* ---- SSRF guard for campus feed fetches ----
   Feed URLs come from the database / bundled list, never from the request,
   but a poisoned row must not turn the server into a proxy for private or
   cloud-metadata addresses. Every hop (including redirects) is re-checked:
   https only, campus-owned host (or the exact bundled feed), no credentials,
   no non-standard port, and every DNS answer must be a public address.
   Residual risk: DNS is re-resolved by fetch itself, so a rebinding race
   between our lookup and the connection cannot be fully closed without a
   pinned-IP fetch; the host allowlist keeps that window to campus hosts. */
const FEED_TIMEOUT_MS = 8000;
const FEED_MAX_BYTES = 2 * 1024 * 1024;
const FEED_MAX_REDIRECTS = 3;

function isPrivateIp(ip: string): boolean {
  const v = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (v.includes(":")) {
    // IPv6: loopback, unspecified, link-local, unique-local, site-local,
    // multicast, documentation, and IPv4-mapped private forms.
    if (v === "::1" || v === "::") return true;
    if (/^fe[89ab]/.test(v) || /^f[cd]/.test(v) || v.startsWith("ff") || v.startsWith("2001:db8"))
      return true;
    const mapped = /::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
    if (mapped) return isPrivateIp(mapped[1]!);
    return false;
  }
  const parts = v.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
    return true;
  const [a, b] = parts as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 169 && b === 254) || // link-local incl. cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 0 || b === 88 || b === 168)) ||
    (a === 198 && (b === 18 || b === 19 || b === 51)) ||
    (a === 203 && b === 0)
  );
}

async function resolveHost(host: string): Promise<string[] | null> {
  try {
    const dns = await import("node:dns/promises");
    const rows = await dns.lookup(host, { all: true, verbatim: true });
    return rows.map((r) => r.address);
  } catch {
    /* fall through to DNS-over-HTTPS (edge runtimes) */
  }
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    const answers: string[] = [];
    for (const type of ["A", "AAAA"]) {
      const res = await fetch(
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`,
        {
          headers: { Accept: "application/dns-json" },
          signal: ctrl.signal,
          redirect: "error",
        },
      );
      if (!res.ok) return null;
      const body = (await res.json()) as { Answer?: Array<{ type?: number; data?: string }> };
      for (const a of body.Answer ?? [])
        if ((a.type === 1 || a.type === 28) && a.data) answers.push(a.data);
    }
    clearTimeout(timer);
    return answers;
  } catch {
    return null;
  }
}

async function safeFeedUrl(raw: string, domain: string): Promise<URL | null> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password) return null;
  if (u.port && u.port !== "443") return null;
  const host = u.hostname.toLowerCase();
  if (
    !host ||
    host.endsWith(".") ||
    host === "localhost" ||
    /\.(local|internal|home|corp|lan)$/.test(host)
  )
    return null;
  const bundled = bundledFeedsFor(domain).some((f) => f.feed_url === raw);
  const campusHost = host === domain || host.endsWith(`.${domain}`);
  if (!bundled && !campusHost) return null;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) {
    return isPrivateIp(host) ? null : u; // IP literal: allowlist above already restricts it
  }
  const addresses = await resolveHost(host);
  if (!addresses || !addresses.length || addresses.some(isPrivateIp)) return null; // fail closed
  return u;
}

async function readCapped(res: Response): Promise<string | null> {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > FEED_MAX_BYTES) return null;
  if (!res.body) {
    const t = await res.text();
    return t.length <= FEED_MAX_BYTES ? t : null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > FEED_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(buf);
}

async function fetchFeed(rawUrl: string, domain: string, feedType: string): Promise<CampusEvent[]> {
  let current = rawUrl;
  for (let hop = 0; hop <= FEED_MAX_REDIRECTS; hop++) {
    const url = await safeFeedUrl(current, domain);
    if (!url) return [];
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FEED_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { Accept: "text/calendar, application/json" },
        redirect: "manual",
        signal: ctrl.signal,
      });
    } catch {
      clearTimeout(timer);
      return [];
    }
    if (res.status >= 300 && res.status < 400) {
      clearTimeout(timer);
      const loc = res.headers.get("location");
      if (!loc || hop === FEED_MAX_REDIRECTS) return [];
      try {
        current = new URL(loc, url).toString();
      } catch {
        return [];
      }
      continue; // next hop re-runs the full SSRF check
    }
    if (!res.ok) {
      clearTimeout(timer);
      return [];
    }
    const type = (res.headers.get("content-type") ?? "").toLowerCase();
    if (type.includes("text/html")) {
      clearTimeout(timer);
      return [];
    }
    const text = await readCapped(res).catch(() => null);
    clearTimeout(timer);
    if (text === null) return [];
    try {
      return (feedType === "localist" ? parseLocalist(JSON.parse(text)) : parseIcs(text)).slice(
        0,
        200,
      );
    } catch {
      return [];
    }
  }
  return [];
}

/* Stampede guard: one refresh per campus per instance, plus a short
   negative cache so a dead feed is not refetched on every tab open. */
const inflight = new Map<string, Promise<CampusEvent[]>>();
const lastAttempt = new Map<string, number>();
const RETRY_MS = 15 * 60 * 1000;

function unfold(ics: string): string[] {
  return ics
    .replace(/\r\n/g, "\n")
    .replace(/\n[ \t]/g, "")
    .split("\n");
}

function unescapeIcs(v: string): string {
  return v.replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");
}

function icsDate(value: string): string | null {
  const v = value.trim();
  let m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(v);
  if (m) {
    const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${m[7] ? "Z" : "Z"}`;
    const d = new Date(iso);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  m = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (m) {
    const d = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

export function parseIcs(text: string): CampusEvent[] {
  const out: CampusEvent[] = [];
  let cur: Record<string, string> | null = null;
  for (const line of unfold(text)) {
    if (line.startsWith("BEGIN:VEVENT")) cur = {};
    else if (line.startsWith("END:VEVENT")) {
      if (cur) {
        const start = cur["DTSTART"] ? icsDate(cur["DTSTART"]) : null;
        if (cur["SUMMARY"] && start) {
          out.push({
            external_id: (cur["UID"] || `${cur["SUMMARY"]}|${start}`).slice(0, 200),
            title: unescapeIcs(cur["SUMMARY"]).slice(0, 180),
            starts_at: start,
            ends_at: cur["DTEND"] ? icsDate(cur["DTEND"]) : null,
            location: cur["LOCATION"] ? unescapeIcs(cur["LOCATION"]).slice(0, 180) : null,
            description: cur["DESCRIPTION"] ? unescapeIcs(cur["DESCRIPTION"]).slice(0, 600) : null,
            link: safeEventLink(cur["URL"]),
          });
        }
      }
      cur = null;
    } else if (cur) {
      const idx = line.indexOf(":");
      if (idx > 0) {
        const key = line.slice(0, idx).split(";")[0]!.toUpperCase();
        cur[key] = line.slice(idx + 1);
      }
    }
  }
  return out;
}

type LocalistPayload = {
  events?: Array<{
    event?: {
      id?: number | string;
      title?: string;
      localist_url?: string;
      description_text?: string;
      description?: string;
      location_name?: string;
      location?: string;
      event_instances?: Array<{ event_instance?: { start?: string; end?: string } }>;
    };
  }>;
};

export function parseLocalist(payload: unknown): CampusEvent[] {
  const data = payload as LocalistPayload;
  const out: CampusEvent[] = [];
  for (const wrap of data.events ?? []) {
    const e = wrap.event;
    if (!e?.title) continue;
    const inst = e.event_instances?.[0]?.event_instance;
    if (!inst?.start) continue;
    const start = new Date(inst.start);
    if (isNaN(start.getTime())) continue;
    const end = inst.end ? new Date(inst.end) : null;
    out.push({
      external_id: String(e.id ?? `${e.title}|${inst.start}`).slice(0, 200),
      title: String(e.title).slice(0, 180),
      starts_at: start.toISOString(),
      ends_at: end && !isNaN(end.getTime()) ? end.toISOString() : null,
      location: (e.location_name ?? e.location ?? null)?.slice(0, 180) ?? null,
      description: (e.description_text ?? e.description ?? null)?.slice(0, 600) ?? null,
      link: safeEventLink(e.localist_url),
    });
  }
  return out;
}

const REFRESH_MS = 6 * 60 * 60 * 1000; // a few times a day

/** Returns cached official events for a campus, refreshing from the feed when stale.
 *  A campus with no feed simply returns an empty list — never an error. */
export async function campusEvents(rawDomain: string): Promise<CampusEvent[]> {
  const domain = String(rawDomain ?? "")
    .trim()
    .toLowerCase();
  // Only real school domains may seed/query feeds (bundled feeds are .edu;
  // a known non-.edu school in the directory is also allowed by caller check).
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain) || domain.length > 253) return [];
  if (!domain.endsWith(".edu") && !bundledFeedsFor(domain).length) return [];
  const running = inflight.get(domain);
  if (running) return running;
  const job = campusEventsInner(domain).finally(() => inflight.delete(domain));
  inflight.set(domain, job);
  return job;
}

async function campusEventsInner(domain: string): Promise<CampusEvent[]> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const horizon = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();

  const { data: existingFeeds } = await supabaseAdmin
    .from("campus_event_feeds")
    .select("feed_url, feed_type")
    .eq("domain", domain)
    .eq("active", true)
    .limit(3);

  let feeds = existingFeeds;
  if (!feeds || !feeds.length) {
    // Self-seed: register this campus's bundled feed(s) so new schools work
    // exactly like the manually configured ones. Bundled URLs still pass
    // the SSRF check at fetch time.
    const bundled = bundledFeedsFor(domain).slice(0, 3);
    if (bundled.length) {
      await supabaseAdmin.from("campus_event_feeds").insert(
        bundled.map((f) => ({
          domain: f.domain,
          feed_url: f.feed_url,
          feed_type: f.feed_type === "localist" ? "localist" : "ics",
          active: true,
        })),
      );
      const { data: seeded } = await supabaseAdmin
        .from("campus_event_feeds")
        .select("feed_url, feed_type")
        .eq("domain", domain)
        .eq("active", true)
        .limit(3);
      feeds = seeded?.length
        ? seeded
        : bundled.map((f) => ({ feed_url: f.feed_url, feed_type: f.feed_type }));
    }
  }

  if (!feeds || !feeds.length) return [];

  const { data: cached } = await supabaseAdmin
    .from("events_cache")
    .select("external_id, title, starts_at, ends_at, location, description, link, fetched_at")
    .eq("domain", domain)
    .gte("starts_at", horizon)
    .order("starts_at", { ascending: true })
    .limit(50);
  const cachedEvents = (cached ?? []).map(
    ({ fetched_at: _f, ...e }) => ({ ...e, link: safeEventLink(e.link) }) as CampusEvent,
  );

  const freshest = Math.max(0, ...(cached ?? []).map((c) => Date.parse(c.fetched_at) || 0));
  if (cached?.length && Date.now() - freshest < REFRESH_MS) return cachedEvents;
  if (Date.now() - (lastAttempt.get(domain) ?? 0) < RETRY_MS) return cachedEvents;
  lastAttempt.set(domain, Date.now());

  const found: CampusEvent[] = [];
  for (const feed of feeds.slice(0, 3)) {
    found.push(...(await fetchFeed(String(feed.feed_url), domain, String(feed.feed_type))));
    if (found.length >= 200) break;
  }

  const upcoming = found
    .filter((e) => e.starts_at >= horizon)
    .sort((a, b) => a.starts_at.localeCompare(b.starts_at))
    .slice(0, 50);

  if (upcoming.length) {
    const { error } = await supabaseAdmin.from("events_cache").upsert(
      upcoming.map((e) => ({ ...e, domain, fetched_at: new Date().toISOString() })),
      { onConflict: "domain,external_id" },
    );
    if (error) console.error("events_cache upsert failed");
    return upcoming;
  }

  return cachedEvents;
}
