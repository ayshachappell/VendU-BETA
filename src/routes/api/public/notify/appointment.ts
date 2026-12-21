import { createFileRoute } from "@tanstack/react-router";
import { json, normalizeBuild, requireStudent } from "@/lib/edu-verification.server";

type Body = { vendorId?: unknown; build?: unknown };

/** Strips anything that could turn a confirmation into attacker-authored text. */
function safeText(v: unknown, max = 80): string {
  return String(v ?? "")
    .replace(/[^\p{L}\p{N} :\-/.,'&+#]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/**
 * US numbers only (the app serves U.S. schools), NANP-valid, and never
 * premium (900/976), toll-free, or special-service numbers. Returns E.164
 * or "". The number always comes from the caller's own profile — a number
 * in the request body is ignored entirely, and it is never shown to anyone.
 */
function usPhone(v: unknown): string {
  let d = String(v ?? "").replace(/[^\d]/g, "");
  if (d.length === 11 && d.startsWith("1")) d = d.slice(1);
  if (d.length !== 10) return "";
  const area = d.slice(0, 3),
    exchange = d.slice(3, 6);
  if (!/^[2-9]/.test(area) || !/^[2-9]/.test(exchange)) return "";
  if (area.endsWith("11") || exchange.endsWith("11")) return ""; // N11 services
  if (["800", "833", "844", "855", "866", "877", "888", "900", "500", "700"].includes(area))
    return "";
  if (exchange === "976" || exchange === "900") return ""; // premium
  if (exchange === "555" && /^01\d\d$/.test(d.slice(6))) return ""; // fictional range
  return `+1${d}`;
}

async function sendSms(to: string, body: string): Promise<"sent" | "unconfigured" | "failed"> {
  const sid = process.env["TWILIO_ACCOUNT_SID"];
  const token = process.env["TWILIO_AUTH_TOKEN"];
  const from = process.env["TWILIO_FROM_NUMBER"];
  if (!sid || !token || !from || !to) return "unconfigured";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${btoa(`${sid}:${token}`)}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ To: to, From: from, Body: body }).toString(),
        signal: ctrl.signal,
        redirect: "error",
      },
    );
    return res.ok ? "sent" : "failed";
  } catch {
    return "failed";
  } finally {
    clearTimeout(timer);
  }
}

/** Max confirmation texts one student can trigger per day. */
const DAILY_SMS_CAP = 10;

/**
 * Appointment confirmations. Only a signed-in student, only for one specific
 * future booking that belongs to them, fixed server wording built from the
 * stored booking, and only to a phone the student has verified as theirs.
 *
 * Schema note (checked Dec 20): profiles has `phone` but no phone-verified
 * column/flow, and profiles.notify is client-writable, so no trustworthy
 * verified marker exists yet. Until a server-set phone_verified_at column
 * and verification flow land, this fails closed instead of texting an
 * unverified (possibly someone else's or premium) number. Phone stays
 * optional and is never returned to any other user.
 */
export const Route = createFileRoute("/api/public/notify/appointment")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const auth = await requireStudent(request);
        if ("response" in auth) return auth.response;
        const email = auth.email.toLowerCase();
        if (Number(request.headers.get("content-length") ?? 0) > 4096) {
          return json({ ok: false, message: "Request too large." }, 413);
        }
        let raw: Body;
        try {
          raw = (await request.json()) as Body;
        } catch {
          return json({ ok: false, message: "Bad request." }, 400);
        }
        const build = normalizeBuild(raw.build, request);
        const vendorId = safeText(raw.vendorId, 64);
        if (!vendorId) return json({ ok: false, message: "Missing booking." }, 400);

        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

        // One specific, future, still-active booking that belongs to the caller.
        const { data: booking } = await supabaseAdmin
          .from("bookings")
          .select("id,vendor_id,service,appointment_at,status,created_at")
          .eq("student_email", email)
          .eq("build", build)
          .eq("vendor_id", vendorId)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (!booking)
          return json({ ok: false, message: "No matching booking for your account." }, 403);
        if (/cancel|complete|declin|no.?show/i.test(String(booking.status ?? ""))) {
          return json({ ok: false, message: "That booking is no longer active." }, 409);
        }
        const appointmentMs = Date.parse(String(booking.appointment_at ?? ""));
        if (!Number.isFinite(appointmentMs) || appointmentMs < Date.now() - 15 * 60_000) {
          return json(
            { ok: false, message: "Text reminders are only for upcoming appointments." },
            409,
          );
        }
        if (appointmentMs > Date.now() + 366 * 24 * 60 * 60_000) {
          return json({ ok: false, message: "That appointment date looks wrong." }, 409);
        }

        const { data: profile } = await supabaseAdmin
          .from("profiles")
          .select("*")
          .eq("email", email)
          .maybeSingle();
        const phone = usPhone(profile?.phone);
        if (!phone) {
          return json(
            {
              ok: false,
              message: "Add a valid U.S. mobile number in Settings to get text reminders.",
            },
            400,
          );
        }
        // Verified-owned gate: only a server-set timestamp counts. The
        // column does not exist yet, so this is intentionally fail-closed.
        const verifiedAt = (profile as Record<string, unknown> | null)?.["phone_verified_at"];
        if (!verifiedAt || !Number.isFinite(Date.parse(String(verifiedAt)))) {
          return json(
            {
              ok: false,
              sms: false,
              message: "Text reminders need a verified mobile number, which is not available yet.",
            },
            503,
          );
        }

        /* Claim-then-count cap + one text per booking/appointment. This
           narrows the race but is not truly atomic: that needs a unique
           constraint / RPC in the schema (verification_attempts has none). */
        const claimKind = `sms:${booking.id}:${Math.floor(appointmentMs / 1000)}`;
        const { data: existing } = await supabaseAdmin
          .from("verification_attempts")
          .select("id")
          .eq("email", email)
          .eq("kind", claimKind)
          .limit(1);
        if (existing?.length) return json({ ok: true, sms: true, duplicate: true });
        const { data: claim, error: claimError } = await supabaseAdmin
          .from("verification_attempts")
          .insert({ email, kind: claimKind })
          .select("id")
          .maybeSingle();
        if (claimError || !claim)
          return json({ ok: false, message: "Could not send that text right now." }, 500);
        const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        const { count } = await supabaseAdmin
          .from("verification_attempts")
          .select("id", { count: "exact", head: true })
          .eq("email", email)
          .like("kind", "sms%")
          .gte("created_at", since);
        if ((count ?? 0) > DAILY_SMS_CAP) {
          await supabaseAdmin.from("verification_attempts").delete().eq("id", claim.id);
          return json({ ok: false, message: "Too many texts today. Try again tomorrow." }, 429);
        }

        const { data: vendorRow } = await supabaseAdmin
          .from("vendors")
          .select("shop_name")
          .eq("id", booking.vendor_id)
          .eq("build", build)
          .maybeSingle();
        const vendor = safeText(vendorRow?.shop_name, 60) || "your vendor";
        const service = safeText(booking.service, 60) || "your appointment";
        const day = new Date(appointmentMs).toISOString().slice(0, 10);
        // Fixed wording; only server-stored vendor/service/date are interpolated.
        const result = await sendSms(
          phone,
          `VendU: you're booked with ${vendor} for ${service} on ${day}. Reply STOP to opt out.`,
        );
        if (result !== "sent") {
          await supabaseAdmin.from("verification_attempts").delete().eq("id", claim.id);
          return json(
            {
              ok: false,
              sms: false,
              message:
                result === "unconfigured"
                  ? "Text reminders are unavailable right now."
                  : "That text could not be sent. Try again.",
            },
            result === "unconfigured" ? 503 : 502,
          );
        }
        return json({ ok: true, sms: true });
      },
    },
  },
});
