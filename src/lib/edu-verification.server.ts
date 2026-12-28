/** Server-only helpers for VendU's students-only .edu verification. */

export type Build = "main" | "beta";

const BLOCKED_PREFIX = /^(admin|postmaster|abuse|root|noreply|no-reply)@/i;

/** Accepts any college address: user@school.edu, user@dept.school.edu, user@school.edu.au style is rejected. */
export function normalizeEduEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  if (email.length < 6 || email.length > 254) return null;
  if (!/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(email)) return null;
  if (!email.endsWith(".edu")) return null;
  if (BLOCKED_PREFIX.test(email)) return null;
  return email;
}

/* ------------------------------------------------------------------ *
 * Access roster (owner decision 2026-12-21). Apart from .edu students,
 * only the addresses named here can sign in. No whole domain and no
 * settings list grants access any more.
 * ------------------------------------------------------------------ */

/** Founder/owner/admin: Main, admin console, live Beta. */
export const OWNER_ADMIN_EMAILS: readonly string[] = [
  "ayshac@integroservicegroup.com",
  "ayshac@venduapp.com",
];
/** Admin only: Main and the admin console, but not a Founder/owner.
 *  Empty since 2026-12-21: the owner removed admin@venduapp.com. */
export const ADMIN_EMAILS: readonly string[] = [];
/** Tester/demo only: no Main, no admin console, no live session. */
export const TESTER_EMAILS: readonly string[] = ["test@venduapp.com", "tests@venduapp.com"];
/** Sign-in removed by the owner, including .edu placeholders. The app
 *  refuses these everywhere; their stored records are left untouched. */
export const REMOVED_EMAILS: readonly string[] = [
  "info@integroservicegroup.com",
  "help@integroservicegroup.com",
  "test@school.edu",
  "test@spelman.edu",
  "admin@venduapp.com",
];

const clean = (email: unknown) =>
  String(email ?? "")
    .trim()
    .toLowerCase();

/** Kept under its old name for callers: the owner addresses. */
export const CEO_EMAILS = OWNER_ADMIN_EMAILS;

/** The one Founder profile (all-school posting, Founder storefront). */
export const FOUNDER_EMAIL = "ayshac@venduapp.com";
export function isFounderEmail(email: string): boolean {
  return clean(email) === FOUNDER_EMAIL;
}

/** Owner addresses: permanent access, never purged. */
export function isCeoEmail(email: string): boolean {
  return OWNER_ADMIN_EMAILS.includes(clean(email));
}
export function isAdminEmail(email: string): boolean {
  return ADMIN_EMAILS.includes(clean(email));
}
/** Owner or admin: the people who may use Main and the admin console. */
export function isStaffEmail(email: string): boolean {
  return isCeoEmail(email) || isAdminEmail(email);
}
export function isRemovedEmail(email: string): boolean {
  return REMOVED_EMAILS.includes(clean(email));
}

/** Tester addresses: demo-only access, never an admin and never a real student. */
export function isTesterEmail(email: string): boolean {
  return TESTER_EMAILS.includes(clean(email));
}
/** Demo-only accounts never get a live session and can never write live data. */
export function isDemoOnlyEmail(email: string): boolean {
  return isTesterEmail(email);
}

/** Named company addresses (owner, admin, tester) sign in with an emailed code. */
export function isInternalEmail(email: string): boolean {
  return isStaffEmail(email) || isTesterEmail(email);
}

/** A .edu student address or a named company address. Removed addresses and
 *  every other non-.edu address are refused. */
export function normalizeAccessEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  if (email.length < 6 || email.length > 254) return null;
  if (isRemovedEmail(email)) return null;
  if (isInternalEmail(email)) return email;
  return normalizeEduEmail(email);
}

export function schoolDomain(email: string): string {
  return email.split("@")[1] ?? "";
}

/** Which build a request belongs to, read from the page address it came
 *  from (/beta/... or /main/... on this same site), never from the body. */
export function buildFromRequest(request?: Request): Build | null {
  if (!request) return null;
  try {
    const referer = request.headers.get("referer");
    if (!referer) return null;
    const page = new URL(referer);
    if (page.host !== new URL(request.url).host) return null;
    if (/^\/beta(\/|$)/.test(page.pathname)) return "beta";
    if (/^\/(main|app)(\/|$)/.test(page.pathname)) return "main";
  } catch {
    /* unreadable address: fall through */
  }
  return null;
}

/** Main is owner/admin only until launch approval. requireStudent() records
 *  here whether the signed-in caller of a request may use it. */
const mainAllowed = new WeakMap<Request, boolean>();

/** True when this company (owner/admin) address may use the Main build. */
export function mayUseMain(email: string | null | undefined): boolean {
  return !!email && isStaffEmail(email);
}

/** The build the request's page address names, or null when it names none. */
function requestedBuild(raw: unknown, request?: Request): Build {
  const derived = buildFromRequest(request);
  if (derived) return derived;
  return raw === "main" ? "main" : "beta";
}

/** Build for this request. Order: the server setting, then the page address
 *  the request came from. The value in the body is only a fallback for
 *  callers with no page address (the bundled native shell, the site root).
 *  Main is returned only for a proven owner/admin caller (pass `email`, or
 *  call after requireStudent()); everyone else is always on Beta. */
export function normalizeBuild(raw: unknown, request?: Request, email?: string | null): Build {
  const forced = process.env["VENDU_BUILD"];
  if (forced === "beta" || forced === "main") return forced;
  if (requestedBuild(raw, request) !== "main") return "beta";
  const allowed =
    email !== undefined ? mayUseMain(email) : !!request && mainAllowed.get(request) === true;
  return allowed ? "main" : "beta";
}

/** A ready 403 when a non-owner asks for Main from a Main page, else null. */
export function mainLockedResponse(request: Request, email: string | null): Response | null {
  if (process.env["VENDU_BUILD"] === "main") return null;
  if (buildFromRequest(request) !== "main" || mayUseMain(email)) return null;
  return json(
    {
      ok: false,
      useBeta: true,
      message: "The main app is not open yet. Opening the Beta app.",
    },
    403,
  );
}

export function normalizeCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.replace(/\D/g, "");
  return code.length === 6 ? code : null;
}

/** Short-lived proof that this browser initiated verification for an address. */
export async function createVerificationLookupToken(email: string): Promise<string> {
  const { createHmac, randomBytes } = await import("node:crypto");
  const secret = process.env["INTERNAL_LOGIN_SECRET"] ?? process.env["SUPABASE_SERVICE_ROLE_KEY"];
  if (!secret) throw new Error("Verification lookup signing is not configured");
  const payload = Buffer.from(
    JSON.stringify({
      email,
      iat: Date.now(),
      exp: Date.now() + LOOKUP_TOKEN_MS,
      nonce: randomBytes(16).toString("hex"),
    }),
  ).toString("base64url");
  const signature = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

/** Validate a verification lookup token and return its bound address. */
export async function emailFromVerificationLookupToken(token: unknown): Promise<string | null> {
  return (await readVerificationLookupToken(token))?.email ?? null;
}

const LOOKUP_TOKEN_MS = 15 * 60 * 1000;
export const LINK_SENT_KIND = "link-sent";
export const LINK_PRESSED_KIND = "link-pressed";
const HANDOFF_KIND_PREFIX = "handoff:";

/**
 * Should the waiting device be signed in? Only when the emailed link was
 * pressed after this device asked for it, this device made the most recent
 * request for that address, and its request has not been used already.
 */
export function mayHandOffSession(input: {
  requestedAt: number;
  pressedAt: number | null;
  latestRequestAt: number | null;
  alreadyUsed: boolean;
}): boolean {
  const slack = 5000; // clock difference between the app server and the database
  if (input.alreadyUsed || input.pressedAt === null) return false;
  if (input.pressedAt < input.requestedAt - slack) return false;
  if (input.latestRequestAt !== null && input.latestRequestAt > input.requestedAt + slack)
    return false;
  return true;
}

/** Record that a sign-in link was emailed and give the asking device its
 *  private waiting ticket. */
export async function issueLinkWaitToken(email: string, from?: unknown): Promise<string> {
  await logAttempt(email, LINK_SENT_KIND);
  try {
    await logAttempt(email, `${LINK_FROM_KIND_PREFIX}${normalizeLinkFrom(from)}`);
  } catch {
    /* only the "go back to ..." wording depends on this */
  }
  return createVerificationLookupToken(email);
}

/** Where a sign-in link was asked for: the installed phone app, the app saved
 *  to a home screen, or a browser. Only used to word the "go back" message. */
export type LinkFrom = "app" | "home" | "web";
const LINK_FROM_KIND_PREFIX = "link-from:";
export function normalizeLinkFrom(raw: unknown): LinkFrom {
  return raw === "app" || raw === "home" ? raw : "web";
}

/**
 * Is a device still waiting for this address's emailed link, and where was it
 * asked from? Pure rule: the newest request counts, unless it was already
 * handed its sign-in or is older than the waiting window.
 */
export function waitingRequest(
  rows: { kind: string; at: number }[],
  now: number,
): LinkFrom | null {
  const sent = rows
    .filter((r) => r.kind === LINK_SENT_KIND && now - r.at <= LOOKUP_TOKEN_MS)
    .sort((a, b) => b.at - a.at)[0];
  if (!sent) return null;
  if (rows.some((r) => r.kind.startsWith(HANDOFF_KIND_PREFIX) && r.at >= sent.at)) return null;
  const from = rows
    .filter((r) => r.kind.startsWith(LINK_FROM_KIND_PREFIX) && r.at >= sent.at - 5000)
    .sort((a, b) => a.at - b.at)[0];
  return normalizeLinkFrom(from?.kind.slice(LINK_FROM_KIND_PREFIX.length));
}

/** Looks up whether a device is waiting for this address's link (see
 *  waitingRequest). Call it before recording the press. */
export async function findWaitingRequest(email: string): Promise<LinkFrom | null> {
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await supabaseAdmin
      .from("verification_attempts")
      .select("kind,created_at")
      .eq("email", email)
      .gte("created_at", new Date(Date.now() - LOOKUP_TOKEN_MS - 60000).toISOString())
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) return null;
    return waitingRequest(
      (data ?? []).map((r) => ({ kind: r.kind, at: Date.parse(r.created_at) })),
      Date.now(),
    );
  } catch {
    return null;
  }
}

/** Record that the emailed sign-in link for this address was pressed. */
export async function recordLinkPressed(email: string): Promise<void> {
  try {
    await logAttempt(email, LINK_PRESSED_KIND);
  } catch {
    /* the pressing device still signs in; only the hand-off is skipped */
  }
}

/**
 * Called by the waiting device. Returns a fresh session for it once the
 * emailed link has been pressed anywhere, or null. Each waiting ticket works
 * once. Tester addresses never receive a live session.
 */
export async function redeemLinkWaitToken(
  token: unknown,
): Promise<
  | null
  | { email: string; demo: true }
  | { email: string; session: { access_token: string; refresh_token: string; expires_at: number } }
> {
  const ticket = await readVerificationLookupToken(token);
  if (!ticket || !ticket.nonce || !ticket.iat) return null;
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const since = new Date(ticket.iat - 60000).toISOString();
  const usedKind = `${HANDOFF_KIND_PREFIX}${ticket.nonce}`;
  const { data, error } = await supabaseAdmin
    .from("verification_attempts")
    .select("kind,created_at")
    .eq("email", ticket.email)
    .in("kind", [LINK_SENT_KIND, LINK_PRESSED_KIND, usedKind])
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) return null;
  const at = (kind: string) => {
    const row = (data ?? []).find((r) => r.kind === kind);
    return row ? Date.parse(row.created_at) : null;
  };
  if (
    !mayHandOffSession({
      requestedAt: ticket.iat,
      pressedAt: at(LINK_PRESSED_KIND),
      latestRequestAt: at(LINK_SENT_KIND),
      alreadyUsed: at(usedKind) !== null,
    })
  )
    return null;
  await logAttempt(ticket.email, usedKind);
  if (isDemoOnlyEmail(ticket.email)) return { email: ticket.email, demo: true };

  // A one-time sign-in made by the server for this address, used immediately.
  const { data: link, error: linkError } = await supabaseAdmin.auth.admin.generateLink({
    type: "magiclink",
    email: ticket.email,
  });
  const hashed = link?.properties?.hashed_token;
  if (linkError || !hashed) return null;
  const { url, key } = authBase();
  const res = await fetch(`${url}/auth/v1/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: key },
    body: JSON.stringify({ type: "magiclink", token_hash: hashed }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_at?: number;
  };
  if (!res.ok || !body.access_token) return null;
  return {
    email: ticket.email,
    session: {
      access_token: body.access_token,
      refresh_token: body.refresh_token ?? "",
      expires_at: body.expires_at ?? 0,
    },
  };
}

async function readVerificationLookupToken(
  token: unknown,
): Promise<{ email: string; iat: number; nonce: string } | null> {
  if (typeof token !== "string" || token.length > 2048) return null;
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra) return null;
  const { createHmac, timingSafeEqual } = await import("node:crypto");
  const secret = process.env["INTERNAL_LOGIN_SECRET"] ?? process.env["SUPABASE_SERVICE_ROLE_KEY"];
  if (!secret) return null;
  const expected = createHmac("sha256", secret).update(payload).digest("base64url");
  const suppliedBytes = Buffer.from(signature);
  const expectedBytes = Buffer.from(expected);
  if (
    suppliedBytes.length !== expectedBytes.length ||
    !timingSafeEqual(suppliedBytes, expectedBytes)
  )
    return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      email?: unknown;
      exp?: unknown;
      iat?: unknown;
      nonce?: unknown;
    };
    if (typeof parsed.exp !== "number" || parsed.exp < Date.now()) return null;
    const email = normalizeAccessEmail(parsed.email);
    if (!email) return null;
    return {
      email,
      iat: typeof parsed.iat === "number" ? parsed.iat : 0,
      nonce:
        typeof parsed.nonce === "string" && /^[0-9a-f]{32}$/.test(parsed.nonce) ? parsed.nonce : "",
    };
  } catch {
    return null;
  }
}

function authBase(): { url: string; key: string } {
  const url = process.env["SUPABASE_URL"];
  const key = process.env["SUPABASE_PUBLISHABLE_KEY"];
  if (!url || !key) throw new Error("Backend auth is not configured");
  return { url: url.replace(/\/$/, ""), key };
}

/** Ask the auth service to email a one-time login code to this address. */
export async function requestEmailCode(email: string, redirectTo?: string) {
  const { url, key } = authBase();
  const res = await fetch(
    `${url}/auth/v1/otp${redirectTo ? `?redirect_to=${encodeURIComponent(redirectTo)}` : ""}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: key },
      body: JSON.stringify({
        email,
        create_user: true,
      }),
    },
  );
  if (res.ok) return { ok: true as const };
  const body = (await res.json().catch(() => ({}))) as { msg?: string; error_description?: string };
  return {
    ok: false as const,
    status: res.status,
    message: body.msg ?? body.error_description ?? "Could not send the code right now.",
  };
}

/** Exchange the 6-digit code for a session. */
export async function verifyEmailCode(email: string, token: string) {
  const { url, key } = authBase();
  const res = await fetch(`${url}/auth/v1/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: key },
    body: JSON.stringify({ type: "email", email, token }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_at?: number;
    msg?: string;
    error_description?: string;
  };
  if (res.ok && body.access_token) {
    return {
      ok: true as const,
      session: {
        access_token: body.access_token,
        refresh_token: body.refresh_token ?? "",
        expires_at: body.expires_at ?? 0,
      },
    };
  }
  return {
    ok: false as const,
    message: body.msg ?? body.error_description ?? "That code didn't work. Try again.",
  };
}

/** Simple abuse guard: max 5 code requests per address per hour. */
/** Kinds of logged attempt that mean "an email was sent to this address".
 *  Everything else in the table (likes, posts, logins, bookings) is ordinary
 *  app activity and must never count against the email limit. */
export const EMAIL_SEND_KIND = "send";
export const EMAIL_CHANGE_KIND_PREFIX = "change-email:";
export function countsAsEmailSend(kind: string): boolean {
  return kind === EMAIL_SEND_KIND || kind.startsWith(EMAIL_CHANGE_KIND_PREFIX);
}

/** At most 5 emails an hour to one address. Counts only emails actually
 *  requested, so a busy student can still ask for a sign-in email. */
export async function tooManyRequests(email: string) {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { count } = await supabaseAdmin
    .from("verification_attempts")
    .select("id", { count: "exact", head: true })
    .eq("email", email)
    .or(`kind.eq.${EMAIL_SEND_KIND},kind.like.${EMAIL_CHANGE_KIND_PREFIX}%`)
    .gte("created_at", since);
  return (count ?? 0) >= 5;
}

export async function logAttempt(email: string, kind: string) {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  await supabaseAdmin.from("verification_attempts").insert({ email, kind });
}

/** True when this address was sent a verification email in the last 30 minutes.
    Lets a reopened tab (which lost its per-tab lookup token) keep polling. */
export async function recentlyRequestedVerification(email: string): Promise<boolean> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const since = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const { data } = await supabaseAdmin
    .from("verification_attempts")
    .select("email")
    .eq("email", email)
    .eq("kind", "send")
    .gte("created_at", since)
    .limit(1);
  return !!data?.length;
}

export async function recordStudent(email: string, build: Build, gradYear: string | null) {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { INTERNAL_DEFAULT_CAMPUS_DOMAIN } = await import("@/lib/campus.server");
  const now = new Date().toISOString();
  await supabaseAdmin.from("students").upsert(
    {
      email,
      school_domain: isInternalEmail(email) ? INTERNAL_DEFAULT_CAMPUS_DOMAIN : schoolDomain(email),
      grad_year: gradYear,
      build,
      verified_at: now,
      last_active_at: now,
      // Permanent-access flag (legacy column name). Owner addresses
      // are never purged. This is NOT Charter
      // status: Charter is earned in-app by referring 3 vendors, .edu only.
      is_founder: isCeoEmail(email),
      ...(isFounderEmail(email) ? { tier: "founder" } : {}),
    },
    { onConflict: "email" },
  );
}

/** Keeps an account alive: inactive students are purged after a year. */
export async function touchStudent(email: string) {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  await supabaseAdmin
    .from("students")
    .update({ last_active_at: new Date().toISOString() })
    .eq("email", email);
}

export function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/** Confirm an access token with the auth service and return the verified email. */
export async function emailFromAccessToken(token: string): Promise<string | null> {
  const { url, key } = authBase();
  const res = await fetch(`${url}/auth/v1/user`, {
    headers: { apikey: key, Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  const body = (await res.json().catch(() => ({}))) as { email?: string };
  const email = body.email?.trim().toLowerCase();
  return email || null;
}

/** Has this address completed verification on this device-independent backend? */
export async function isVerifiedStudent(email: string): Promise<boolean> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data } = await supabaseAdmin
    .from("students")
    .select("email")
    .eq("email", email)
    .maybeSingle();
  // Read-only: a public caller naming someone else's address must never
  // change that account. Activity is recorded only after sign-in is proven.
  return !!data;
}

/** Exchange the parameters carried by an emailed sign-in link for a session.
 *  Covers both link shapes GoTrue can produce: `token_hash` (implicit/verify
 *  redirects) and `code` (PKCE redirects). */
export async function emailFromLinkParams(params: {
  tokenHash?: string | undefined;
  type?: string | undefined;
  code?: string | undefined;
}): Promise<string | null> {
  const { url, key } = authBase();
  let accessToken: string | null = null;

  if (params.tokenHash) {
    const res = await fetch(`${url}/auth/v1/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: key },
      body: JSON.stringify({
        type: params.type && /^[a-z_]+$/.test(params.type) ? params.type : "magiclink",
        token_hash: params.tokenHash,
      }),
    });
    const body = (await res.json().catch(() => ({}))) as { access_token?: string };
    accessToken = body.access_token ?? null;
  }

  if (!accessToken && params.code) {
    const res = await fetch(`${url}/auth/v1/token?grant_type=pkce`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: key },
      body: JSON.stringify({ auth_code: params.code }),
    });
    const body = (await res.json().catch(() => ({}))) as { access_token?: string };
    accessToken = body.access_token ?? null;
  }

  if (!accessToken) return null;
  return emailFromAccessToken(accessToken);
}

/* ------------------------------------------------------------------ *
 * Session-bound identity.
 *
 * A student's identity is the signed session issued at verification —
 * never an email typed into a JSON body. Every endpoint that writes or
 * deletes on behalf of a student must go through requireStudent().
 * ------------------------------------------------------------------ */

/** Requests whose session is real but whose address lost its access. */
const accessRemoved = new WeakSet<Request>();

/** Pull the verified email out of the request's `Authorization: Bearer` token. */
export async function sessionEmail(request: Request): Promise<string | null> {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return null;
  const token = (match[1] ?? "").trim();
  if (!token || token.length > 4096) return null;
  const raw = await emailFromAccessToken(token);
  const email = raw ? normalizeAccessEmail(raw) : null;
  // A genuine session for an address that may no longer sign in.
  if (raw && !email) accessRemoved.add(request);
  return email;
}

/** Either the signed-in student's email, or a ready-to-return 401 Response. */
export async function requireStudent(
  request: Request,
): Promise<{ email: string } | { response: Response }> {
  const email = await sessionEmail(request);
  if (!email && accessRemoved.has(request)) {
    return {
      response: json(
        {
          ok: false,
          accessRemoved: true,
          message: "This address no longer has access to The VendU App.",
        },
        401,
      ),
    };
  }
  if (!email) {
    return {
      response: json(
        { ok: false, needsAuth: true, message: "Sign in with your school email to continue." },
        401,
      ),
    };
  }
  if (isDemoOnlyEmail(email)) {
    return {
      response: json({ ok: false, message: "Tester accounts only open the demo." }, 403),
    };
  }
  mainAllowed.set(request, mayUseMain(email));
  const locked = mainLockedResponse(request, email);
  if (locked) return { response: locked };
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: stu } = await supabaseAdmin
      .from("students")
      .select("banned_at,tier")
      .eq("email", email)
      .maybeSingle();
    const row = stu as unknown as { banned_at?: string | null; tier?: string | null } | null;
    if (row && (row.banned_at || row.tier === "banned"))
      return {
        response: json({ ok: false, message: "This account cannot access The VendU App." }, 403),
      };
  } catch {
    /* ban lookup unavailable: the verified-student check below still applies */
  }
  if (!(await isVerifiedStudent(email))) {
    return {
      response: json(
        { ok: false, needsAuth: true, message: "Verify your school email first." },
        401,
      ),
    };
  }
  await touchStudent(email);
  return { email };
}

/* ------------------------------------------------------------------ *
 * Passwords: after the one-time school-email check, a student sets a
 * password and simply logs in with it on any device from then on.
 * ------------------------------------------------------------------ */

export const PASSWORD_RULE = "8+ characters with a letter, a number and a symbol";

/** The one password rule, used at sign-up, password change and sign-in:
 *  8-72 characters with a letter, a number and a symbol. */
export function normalizePassword(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const pw = raw;
  if (pw.length < 8 || pw.length > 72) return null;
  if (!/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw) || !/[^A-Za-z0-9]/.test(pw)) return null;
  return pw;
}
export function validDisplayName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const n = raw.trim().replace(/\s+/g, " ");
  if (!n || n.length > 60) return null;
  return /^[\p{L}][\p{L} .'-]*$/u.test(n) ? n : null;
}
export async function rateLimited(
  key: string,
  kind: string,
  max: number,
  windowMs: number,
): Promise<boolean> {
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const since = new Date(Date.now() - windowMs).toISOString();
    const { count } = await supabaseAdmin
      .from("verification_attempts")
      .select("id", { count: "exact", head: true })
      .eq("email", key)
      .eq("kind", kind)
      .gte("created_at", since);
    if ((count ?? 0) >= max) return true;
    await supabaseAdmin.from("verification_attempts").insert({ email: key, kind });
    return false;
  } catch {
    return false;
  }
}
/**
 * Attempt counter for one address as seen from one requester. Limits on
 * public sign-in steps are counted per requester, never per address alone, so
 * a stranger who types someone else's email can only use up their own tries.
 * Stored hashed: no email or network address is kept in the counter.
 */
export async function requesterKeyFrom(email: string, ip: string): Promise<string> {
  const raw = `${String(email).trim().toLowerCase()}|${ip}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return `rk:${hex.slice(0, 40)}`;
}
export function requesterKey(email: string, request: Request): Promise<string> {
  return requesterKeyFrom(email, requestIp(request));
}

export function requestIp(request: Request): string {
  return (
    request.headers.get("cf-connecting-ip") ||
    request.headers.get("x-forwarded-for")?.split(",")[0] ||
    "unknown"
  )
    .trim()
    .slice(0, 64);
}

/** Set (or change) the password of the signed-in account. */
export async function setPasswordWithToken(accessToken: string, password: string) {
  const { url, key } = authBase();
  const res = await fetch(`${url}/auth/v1/user`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      apikey: key,
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ password }),
  });
  if (res.ok) return { ok: true as const };
  const body = (await res.json().catch(() => ({}))) as { msg?: string; error_description?: string };
  return {
    ok: false as const,
    message: body.msg ?? body.error_description ?? "Could not save that password.",
  };
}

/** Email + password sign-in. */
export async function passwordLogin(email: string, password: string) {
  const { url, key } = authBase();
  const res = await fetch(`${url}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: key },
    body: JSON.stringify({ email, password }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_at?: number;
    msg?: string;
    error_description?: string;
  };
  if (res.ok && body.access_token) {
    return {
      ok: true as const,
      session: {
        access_token: body.access_token,
        refresh_token: body.refresh_token ?? "",
        expires_at: body.expires_at ?? 0,
      },
    };
  }
  return {
    ok: false as const,
    message: body.msg ?? body.error_description ?? "That email and password didn't match.",
  };
}

/** Sign the account out on every device it is signed in on. */
export async function signOutEverywhere(accessToken: string) {
  const { url, key } = authBase();
  const res = await fetch(`${url}/auth/v1/logout?scope=global`, {
    method: "POST",
    headers: { apikey: key, Authorization: `Bearer ${accessToken}` },
  });
  return res.ok;
}

/* ------------------------------------------------------------------ *
 * Internal sign-in: company addresses (CEO, admin and @venduapp.com
 * tester accounts) sign in without typing a password, but they must
 * prove they own the address by opening the one-time code we email to
 * it. Student (.edu) accounts always type their own password.
 * ------------------------------------------------------------------ */
export async function internalCodeRequest(email: string, redirectTo?: string) {
  if (!isInternalEmail(email))
    return { ok: false as const, message: "That address needs a password." };
  return requestEmailCode(email, redirectTo);
}

export async function internalCodeVerify(email: string, code: string) {
  if (!isInternalEmail(email))
    return { ok: false as const, message: "That address needs a password." };
  const clean = String(code ?? "")
    .replace(/\D/g, "")
    .slice(0, 10);
  if (!clean) return { ok: false as const, message: "Enter the code we emailed you." };
  return verifyEmailCode(email, clean);
}

/** Swap a refresh token for a fresh session so long-lived devices stay signed in. */

export async function refreshSession(refreshToken: string) {
  const { url, key } = authBase();
  const res = await fetch(`${url}/auth/v1/token?grant_type=refresh_token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: key },
    body: JSON.stringify({ refresh_token: refreshToken }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_at?: number;
  };
  if (!res.ok || !body.access_token) return null;
  return {
    access_token: body.access_token,
    refresh_token: body.refresh_token ?? refreshToken,
    expires_at: body.expires_at ?? 0,
  };
}
