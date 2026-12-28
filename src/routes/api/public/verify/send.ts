import { createFileRoute } from "@tanstack/react-router";
import {
  issueLinkWaitToken,
  json,
  logAttempt,
  mainLockedResponse,
  normalizeAccessEmail,
  requestEmailCode,
  rateLimited,
  requestIp,
  requesterKey,
} from "@/lib/edu-verification.server";

export const Route = createFileRoute("/api/public/verify/send")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return json({ ok: false, message: "Invalid request." }, 400);
        }
        const email = normalizeAccessEmail((body as { email?: unknown })?.email);
        if (!email) {
          return json(
            { ok: false, message: "Use your college email — it has to end in .edu" },
            400,
          );
        }
        const locked = mainLockedResponse(request, email);
        if (locked) return locked;
        // Counted per requester, so nobody can use up another student's emails.
        if (
          (await rateLimited(await requesterKey(email, request), "send-from", 5, 3600000)) ||
          (await rateLimited(requestIp(request), "send-ip", 20, 3600000))
        ) {
          return json(
            { ok: false, message: "Too many codes requested. Try again in an hour." },
            429,
          );
        }
        await logAttempt(email, "send");
        const origin = new URL(request.url).origin;
        // Always return to the site root: it is the one URL guaranteed to be an
        // allowed auth redirect. The root page then forwards to the right build.
        const result = await requestEmailCode(email, `${origin}/`);
        if (!result.ok) {
          return json({ ok: false, message: result.message }, 502);
        }
        return json({ ok: true, lookupToken: await issueLinkWaitToken(email, (body as { from?: unknown })?.from) });

      },
    },
  },
});
