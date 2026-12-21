/** Owner/admin pass for the Main page (server-only).
 *
 *  The Main page is not a public file: the server hands it out only to a
 *  browser carrying this pass, which is issued after the server itself has
 *  proven the signed-in person is an owner/admin. Everyone else is sent to
 *  Beta. The pass is re-checked against the owner list on every use. */
import { mayUseMain } from "@/lib/edu-verification.server";

export const MAIN_PASS_COOKIE = "vendu_main_pass";
const LIFETIME_MS = 12 * 60 * 60 * 1000;

function secret(): string | null {
  return process.env["INTERNAL_LOGIN_SECRET"] ?? process.env["SUPABASE_SERVICE_ROLE_KEY"] ?? null;
}

async function sign(payload: string, key: string): Promise<string> {
  const { createHmac } = await import("node:crypto");
  return createHmac("sha256", key).update(`main-pass:${payload}`).digest("base64url");
}

function cookieLine(value: string, maxAgeSeconds: number): string {
  // SameSite=None so the pass also works inside the editor preview frame.
  return `${MAIN_PASS_COOKIE}=${value}; Path=/main; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=None`;
}

/** A Set-Cookie line for a proven owner/admin, or null for anyone else. */
export async function mainPassCookie(email: string | null | undefined): Promise<string | null> {
  const key = secret();
  const clean = String(email ?? "")
    .trim()
    .toLowerCase();
  if (!key || !mayUseMain(clean)) return null;
  const payload = Buffer.from(
    JSON.stringify({ email: clean, exp: Date.now() + LIFETIME_MS }),
  ).toString("base64url");
  return cookieLine(`${payload}.${await sign(payload, key)}`, LIFETIME_MS / 1000);
}

export function clearMainPassCookie(): string {
  return cookieLine("", 0);
}

/** Adds the pass to a response when the proven caller is an owner/admin. */
export async function withMainPass(
  response: Response,
  email: string | null | undefined,
): Promise<Response> {
  const cookie = await mainPassCookie(email);
  if (cookie) response.headers.append("Set-Cookie", cookie);
  return response;
}

/** The owner/admin address a request's pass proves, or null. */
export async function mainPassEmail(request: Request): Promise<string | null> {
  const key = secret();
  if (!key) return null;
  const header = request.headers.get("cookie") ?? "";
  let value = "";
  for (const part of header.split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === MAIN_PASS_COOKIE) value = part.slice(at + 1).trim();
  }
  if (!value || value.length > 1024) return null;
  const [payload, signature, extra] = value.split(".");
  if (!payload || !signature || extra) return null;
  const { timingSafeEqual } = await import("node:crypto");
  const supplied = Buffer.from(signature);
  const expected = Buffer.from(await sign(payload, key));
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      email?: unknown;
      exp?: unknown;
    };
    if (typeof parsed.email !== "string" || typeof parsed.exp !== "number") return null;
    if (parsed.exp < Date.now() || !mayUseMain(parsed.email)) return null;
    return parsed.email;
  } catch {
    return null;
  }
}

/** Where everyone without a valid pass is sent. */
export function toBeta(request: Request): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: new URL("/beta/index.html", request.url).toString(),
      "Cache-Control": "private, no-store",
    },
  });
}
