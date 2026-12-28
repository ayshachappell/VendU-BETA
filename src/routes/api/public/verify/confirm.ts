import { createFileRoute } from "@tanstack/react-router";
import {
  emailFromAccessToken,
  json,
  normalizeAccessEmail,
  findWaitingRequest,
  normalizeBuild,
  recordLinkPressed,
  recordStudent,
} from "@/lib/edu-verification.server";
import { withMainPass } from "@/lib/main-pass.server";

/** Called when a student opens the emailed sign-in link. Records the verification
 *  server-side so the original device/tab can unlock even if the link opened
 *  inside a mail app's in-app browser. */
export const Route = createFileRoute("/api/public/verify/confirm")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let body: Record<string, unknown>;
        try {
          body = (await request.json()) as Record<string, unknown>;
        } catch {
          return json({ ok: false, message: "Invalid request." }, 400);
        }
        const token = typeof body["token"] === "string" ? body["token"] : "";
        if (!token) return json({ ok: false, message: "Missing token." }, 400);

        const rawEmail = await emailFromAccessToken(token);
        const email = rawEmail ? normalizeAccessEmail(rawEmail) : null;
        if (!email) return json({ ok: false, message: "That link is no longer valid." }, 401);

        const gradYearRaw = body["gradYear"];
        const gradYear =
          typeof gradYearRaw === "string" && /^\d{4}$/.test(gradYearRaw) ? gradYearRaw : null;
        await recordStudent(email, normalizeBuild(body["build"], request, email), gradYear);
        // Lets the device that asked for the link unlock too.
        const waiting = await findWaitingRequest(email);
        await recordLinkPressed(email);
        /* `waiting` says a device asked for this link and is still waiting: the
           sign-in belongs there, wherever the link itself was opened. */
        return withMainPass(json({ ok: true, email, waiting }), email);
      },
    },
  },
});
