/** Signed admin sessions for the VendU moderation console (server-only). */

function secret(): string {
  const s = process.env["ADMIN_SESSION_SECRET"];
  if (!s) throw new Error("Admin sessions are not configured");
  return s;
}

function b64url(bytes: Uint8Array): string {
  let bin = "";
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sign(payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret()),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return b64url(new Uint8Array(sig));
}

/** 2-hour signed token: "<email>|<expiry>.<hmac>" */
export async function issueAdminToken(email: string): Promise<string> {
  const payload = `${email}|${Date.now() + 2 * 60 * 60 * 1000}`;
  return `${b64url(new TextEncoder().encode(payload))}.${await sign(payload)}`;
}

export async function adminEmailFromToken(token: unknown): Promise<string | null> {
  if (typeof token !== "string" || !token.includes(".")) return null;
  const [head, sig] = token.split(".");
  if (!head || !sig) return null;
  let payload: string;
  try {
    payload = atob(head.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return null;
  }
  const expected = await sign(payload);
  if (expected.length !== sig.length) return null;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  if (diff !== 0) return null;
  const [email, expRaw] = payload.split("|");
  if (!email || !expRaw) return null;
  if (Number(expRaw) < Date.now()) return null;
  return email;
}
