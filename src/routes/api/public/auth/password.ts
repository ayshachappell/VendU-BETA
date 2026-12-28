import { createFileRoute } from "@tanstack/react-router";
import {
  internalCodeRequest,
  internalCodeVerify,
  isInternalEmail,
  issueLinkWaitToken,
  isFounderEmail,
  isDemoOnlyEmail,
  isVerifiedStudent,
  mainLockedResponse,
  mayUseMain,
  buildFromRequest,
  json,
  logAttempt,
  normalizeAccessEmail,
  normalizeBuild,
  normalizePassword,
  PASSWORD_RULE,
  passwordLogin,
  recordStudent,
  requireStudent,
  setPasswordWithToken,
  signOutEverywhere,
  rateLimited,
  requestIp,
  requesterKey,
  touchStudent,
} from "@/lib/edu-verification.server";
import { withMainPass } from "@/lib/main-pass.server";

function bearer(request: Request): string {
  const m = /^Bearer\s+(.+)$/i.exec((request.headers.get("authorization") ?? "").trim());
  return (m?.[1] ?? "").trim();
}

/** Password sign-in for students who already verified their school email. */
export const Route = createFileRoute("/api/public/auth/password")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let body: Record<string, unknown>;
        try {
          body = (await request.json()) as Record<string, unknown>;
        } catch {
          return json({ ok: false, message: "Bad request." }, 400);
        }
        const action = String(body["action"] ?? "").slice(0, 24);

        /* Log in with email + password — no school-email screen needed.
           Company addresses (CEO, admin, @venduapp.com testers) sign in
           with the email alone, then tap the sign-in link emailed
           to that address. */
        if (action === "login") {
          const email = normalizeAccessEmail(body["email"]);
          if (!email) return json({ ok: false, message: "Enter your email." }, 400);
          /* The emailed link returns to the site root, which forwards to the
             build the request came from — same as the student verify flow. */
          const origin = new URL(request.url).origin;
          /* Main is owner/admin only: anyone else is sent to Beta before any
             password check or email is attempted. */
          const locked = mainLockedResponse(request, email);
          if (locked) return locked;
          /* An owner/admin who asked from Main returns to Main; every other
             emailed link returns to the root, which opens Beta. */
          const back =
            buildFromRequest(request) === "main" && mayUseMain(email)
              ? `${origin}/?build=main`
              : `${origin}/`;

          /* Company addresses skip the password, but they still have to tap
             the sign-in link we email to that address. */
          /* Tester addresses open the on-device demo only: no password, no
             code, and no live session is ever issued for them. */
          if (isDemoOnlyEmail(email)) {
            // Demo entry requires proof of mailbox ownership via emailed code.
            if (await rateLimited(await requesterKey(email, request), "demo", 5, 3600000))
              return json({ ok: false, message: "Too many attempts. Try again later." }, 429);
            const r = await internalCodeRequest(email, back);
            if (!r.ok) return json({ ok: false, message: "Could not send a code right now." }, 502);
            return json({
              ok: true,
              email,
              codeSent: true,
              lookupToken: await issueLinkWaitToken(email, body["from"]),
            });
          }

          /* The Founder signs in with a password; with the box left empty we
             email a sign-in link instead (until a password is set). */
          if (isFounderEmail(email) && !normalizePassword(body["password"])) {
            await logAttempt(email, "login");
            const result = await internalCodeRequest(email, back);
            if (!result.ok) return json({ ok: false, message: result.message }, 401);
            return json({
              ok: true,
              email,
              internal: true,
              codeSent: true,
              lookupToken: await issueLinkWaitToken(email, body["from"]),
            });
          }

          if (isInternalEmail(email) && !isFounderEmail(email)) {
            await logAttempt(email, "login");
            const result = await internalCodeRequest(email, back);
            if (!result.ok) return json({ ok: false, message: result.message }, 401);
            return json({
              ok: true,
              email,
              internal: true,
              codeSent: true,
              lookupToken: await issueLinkWaitToken(email, body["from"]),
            });
          }

          const password = normalizePassword(body["password"]);
          if (!password)
            return json(
              {
                ok: false,
                message: body["password"]
                  ? `Passwords are ${PASSWORD_RULE}. If yours is older, tap Forgot your password.`
                  : "Enter your email and password.",
              },
              400,
            );
          if (
            (await rateLimited(await requesterKey(email, request), "login", 10, 3600000)) ||
            (await rateLimited(requestIp(request), "login-ip", 30, 3600000))
          )
            return json({ ok: false, message: "Too many attempts. Try again later." }, 429);
          /* Founder: if the password hasn't been set yet (or doesn't match),
             email a one-time code so she can still get in and set it. */
          if (isFounderEmail(email)) {
            const result = await passwordLogin(email, password);
            if (result.ok) {
              await touchStudent(email);
              return withMainPass(json({ ok: true, email, session: result.session }), email);
            }
            return json({ ok: false, message: "That email and password didn't match." }, 401);
          }
          if (!(await isVerifiedStudent(email)))
            return json(
              {
                ok: false,
                message: "That email and password didn't match.",
              },
              401,
            );
          const result = await passwordLogin(email, password);
          if (!result.ok) return json({ ok: false, message: result.message }, 401);
          await touchStudent(email);
          return withMainPass(json({ ok: true, email, session: result.session }), email);
        }

        /* Second half of the company sign-in: the emailed code proves the
           person really owns that company address. */
        if (action === "internalVerify") {
          const email = normalizeAccessEmail(body["email"]);
          if (
            await rateLimited(
              await requesterKey(String(body["email"] ?? "").slice(0, 254), request),
              "internal-verify",
              10,
              3600000,
            )
          )
            return json({ ok: false, message: "Too many attempts. Try again later." }, 429);
          if (!email || !isInternalEmail(email)) {
            return json({ ok: false, message: "That address needs a password." }, 400);
          }
          const result = await internalCodeVerify(email, String(body["code"] ?? ""));
          if (!result.ok) return json({ ok: false, message: result.message }, 401);
          if (isDemoOnlyEmail(email)) return json({ ok: true, email, demo: true });
          await recordStudent(email, normalizeBuild(body["build"], request, email), null);
          await touchStudent(email);
          return withMainPass(
            json({ ok: true, email, internal: true, session: result.session }),
            email,
          );
        }

        const auth = await requireStudent(request);
        if ("response" in auth) return auth.response;
        const token = bearer(request);

        /* Create or change the password on the signed-in account. */
        if (action === "set") {
          const password = normalizePassword(body["password"]);
          const confirm = normalizePassword(body["confirm"]);
          if (!password) return json({ ok: false, message: `Use ${PASSWORD_RULE}.` }, 400);
          if (password !== confirm)
            return json({ ok: false, message: "Both passwords have to match." }, 400);
          const result = await setPasswordWithToken(token, password);
          if (!result.ok) return json({ ok: false, message: result.message }, 400);
          return json({ ok: true });
        }

        /* Signed out everywhere — for a lost or replaced phone. */
        if (action === "logoutAll") {
          const ok = await signOutEverywhere(token);
          if (!ok)
            return json({ ok: false, message: "Could not sign out the other devices." }, 502);
          return json({ ok: true });
        }

        return json({ ok: false, message: "Unknown action." }, 400);
      },
    },
  },
});
