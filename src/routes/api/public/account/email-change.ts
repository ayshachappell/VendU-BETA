import { createFileRoute } from "@tanstack/react-router";
import {
  json,
  logAttempt,
  normalizeEduEmail,
  passwordLogin,
  EMAIL_CHANGE_KIND_PREFIX,
  rateLimited,
  requestEmailCode,
  requireStudent,
  schoolDomain,
  tooManyRequests,
} from "@/lib/edu-verification.server";
import { domainForEmail } from "@/lib/vendu-core.server";
import { moveAccountEmail } from "@/lib/account-data.server";

type Body = Record<string, unknown>;

const PENDING = EMAIL_CHANGE_KIND_PREFIX;

/**
 * Lets a student move their account to a different verified .edu address
 * (transfer, re-enrolment, new school email). The move only completes after
 * the student opens the sign-in link sent to the new address.
 */
export const Route = createFileRoute("/api/public/account/email-change")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let raw: Body;
        try {
          raw = (await request.json()) as Body;
        } catch {
          return json({ ok: false, message: "Bad request." }, 400);
        }
        const action = String(raw["action"] ?? "");
        const auth = await requireStudent(request);
        if ("response" in auth) return auth.response;
        const email = auth.email;
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

        if (action === "start") {
          const next = normalizeEduEmail(raw["email"]);
          if (!next) {
            return json(
              { ok: false, message: "Enter your new school email — it has to end in .edu" },
              400,
            );
          }
          if (next === email) {
            return json({ ok: false, message: "That's already your school email." }, 400);
          }
          const { data: taken } = await supabaseAdmin
            .from("students")
            .select("email")
            .eq("email", next)
            .maybeSingle();
          if (taken) {
            return json(
              { ok: false, message: "That school email already has a VendU account." },
              409,
            );
          }
          /* Fresh proof it is really the account owner: the current password
             is typed again. A signed-in session alone is not enough. */
          if (await rateLimited(email, "email-change", 3, 24 * 60 * 60 * 1000))
            return json(
              { ok: false, message: "Too many email changes today. Try again tomorrow." },
              429,
            );
          const password = typeof raw["password"] === "string" ? raw["password"] : "";
          if (!password)
            return json(
              { ok: false, needsPassword: true, message: "Enter your current password to continue." },
              401,
            );
          const proof = await passwordLogin(email, password);
          if (!proof.ok)
            return json(
              {
                ok: false,
                needsPassword: true,
                message:
                  "That password didn't match. If you never set one, add a password in Settings first.",
              },
              401,
            );
          if (await tooManyRequests(next))
            return json(
              { ok: false, message: "Too many emails sent to that address. Try again in an hour." },
              429,
            );
          await logAttempt(next, `${PENDING}${email}`);
          const origin = new URL(request.url).origin;
          const sent = await requestEmailCode(next, `${origin}/`);
          if (!sent.ok) return json({ ok: false, message: sent.message }, 502);
          return json({ ok: true, email: next });
        }

        /* Called once the student is signed in on the new address. */
        if (action === "complete") {
          const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
          const { data: pending } = await supabaseAdmin
            .from("verification_attempts")
            .select("kind,created_at")
            .eq("email", email)
            .like("kind", `${PENDING}%`)
            .gte("created_at", since)
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();
          const previous = pending?.kind ? String(pending.kind).slice(PENDING.length) : "";
          if (!previous || previous === email) return json({ ok: true, moved: false });

          const { data: old } = await supabaseAdmin
            .from("students")
            .select("*")
            .eq("email", previous)
            .maybeSingle();
          if (!old) return json({ ok: true, moved: false });

          const domain = domainForEmail(email) || schoolDomain(email);

          /* Clear the empty rows the fresh sign-in just created. */
          await supabaseAdmin.from("students").delete().eq("email", email);
          await supabaseAdmin.from("profiles").delete().eq("email", email);
          await supabaseAdmin.from("referral_codes").delete().eq("email", email);

          const { failed } = await moveAccountEmail(previous, email, domain);
          if (failed.includes("students"))
            return json(
              { ok: false, moved: false, message: "Could not move your account. Nothing was changed." },
              500,
            );

          await supabaseAdmin
            .from("verification_attempts")
            .delete()
            .eq("email", email)
            .like("kind", `${PENDING}%`);

          if (failed.length) console.error("email change incomplete", { steps: failed });
          return json({
            ok: failed.length === 0,
            moved: true,
            from: previous,
            email,
            domain,
            ...(failed.length
              ? { message: "Your account moved, but some history did not. Contact support." }
              : {}),
          });
        }

        return json({ ok: false, message: "Unknown action." }, 400);
      },
    },
  },
});
