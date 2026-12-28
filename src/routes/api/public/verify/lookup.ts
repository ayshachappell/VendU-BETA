import { createFileRoute } from "@tanstack/react-router";
import {
  emailFromVerificationLookupToken,
  isVerifiedStudent,
  json,
  redeemLinkWaitToken,
} from "@/lib/edu-verification.server";
import { withMainPass } from "@/lib/main-pass.server";

/** Polled by the device that asked for a sign-in link. Once the emailed link
 *  has been pressed (on any device), this device is signed in too. Only the
 *  holder of the private waiting ticket for the latest request gets a session,
 *  and each ticket works once. */
export const Route = createFileRoute("/api/public/verify/lookup")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return json({ ok: false, verified: false }, 400);
        }
        const payload = body as { lookupToken?: unknown };
        const email = await emailFromVerificationLookupToken(payload?.lookupToken);
        if (!email) return json({ ok: false, verified: false }, 401);
        const handed = await redeemLinkWaitToken(payload.lookupToken);
        if (handed && "demo" in handed)
          return json({ ok: true, verified: true, email: handed.email, demo: true });
        if (handed)
          return withMainPass(
            json({ ok: true, verified: true, email: handed.email, session: handed.session }),
            handed.email,
          );
        return json({ ok: true, verified: await isVerifiedStudent(email) });
      },
    },
  },
});
