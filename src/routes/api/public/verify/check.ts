import { createFileRoute } from "@tanstack/react-router";
import {
  json,
  logAttempt,
  normalizeBuild,
  normalizeCode,
  normalizeAccessEmail,
  rateLimited,
  recordStudent,
  requestIp,
  requesterKey,
  verifyEmailCode,
} from "@/lib/edu-verification.server";

export const Route = createFileRoute("/api/public/verify/check")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let body: Record<string, unknown>;
        try {
          body = (await request.json()) as Record<string, unknown>;
        } catch {
          return json({ ok: false, message: "Invalid request." }, 400);
        }
        const email = normalizeAccessEmail(body["email"]);
        const code = normalizeCode(body["code"]);
        if (!email) return json({ ok: false, message: "Enter your .edu email again." }, 400);
        if (!code) return json({ ok: false, message: "Enter the 6-digit code." }, 400);

        if (
          (await rateLimited(await requesterKey(email, request), "check", 10, 3600000)) ||
          (await rateLimited(requestIp(request), "check-ip", 30, 3600000))
        )
          return json({ ok: false, message: "Too many attempts. Try again later." }, 429);
        const result = await verifyEmailCode(email, code);
        if (!result.ok) return json({ ok: false, message: result.message }, 401);

        const gradYearRaw = body["gradYear"];
        const gradYear =
          typeof gradYearRaw === "string" && /^\d{4}$/.test(gradYearRaw) ? gradYearRaw : null;
        await recordStudent(email, normalizeBuild(body["build"], request, email), gradYear);

        return json({ ok: true, email, session: result.session });
      },
    },
  },
});
