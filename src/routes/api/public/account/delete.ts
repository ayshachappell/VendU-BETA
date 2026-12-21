import { createFileRoute } from "@tanstack/react-router";
import { json, requireStudent } from "@/lib/edu-verification.server";
import { deleteAccountEverywhere } from "@/lib/account-data.server";

/**
 * Permanent account deletion (required by the App Store / Play Store).
 * Deletes only the signed-in student's own data: identity comes from the
 * session token issued at verification, never from the request body.
 */
export const Route = createFileRoute("/api/public/account/delete")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const auth = await requireStudent(request);
        if ("response" in auth) return auth.response;

        const { failed } = await deleteAccountEverywhere(auth.email);
        if (failed.length) {
          console.error("account deletion incomplete", { steps: failed });
          return json(
            {
              ok: false,
              deleted: false,
              message: "Deletion did not finish. Contact support so we can complete it.",
            },
            500,
          );
        }
        return json({ ok: true, deleted: true });
      },
    },
  },
});
