import { createFileRoute } from "@tanstack/react-router";
import { json, mayUseMain, sessionEmail } from "@/lib/edu-verification.server";
import { clearMainPassCookie, mainPassCookie } from "@/lib/main-pass.server";

/** Gives a signed-in owner/admin the pass that opens the Main page, and takes
 *  it away at sign-out. The caller is proven from the signed session only. */
export const Route = createFileRoute("/api/public/auth/main-pass")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const email = await sessionEmail(request);
        const cookie = email && mayUseMain(email) ? await mainPassCookie(email) : null;
        const response = cookie ? json({ ok: true }) : json({ ok: false, useBeta: true }, 403);
        response.headers.append("Set-Cookie", cookie ?? clearMainPassCookie());
        return response;
      },
      DELETE: async () => {
        const response = json({ ok: true });
        response.headers.append("Set-Cookie", clearMainPassCookie());
        return response;
      },
    },
  },
});
