import { createFileRoute } from "@tanstack/react-router";
import {
  mayUseMain,
  json,
  normalizeBuild,
  rateLimited,
  requestEmailCode,
  requestIp,
  requesterKey,
  verifyEmailCode,
} from "@/lib/edu-verification.server";
import { adminEmailFromToken, issueAdminToken } from "@/lib/admin-session.server";
import { deleteAccountEverywhere } from "@/lib/account-data.server";

function str(v: unknown, max = 400): string {
  return String(v ?? "")
    .trim()
    .slice(0, max);
}

/**
 * Moderation console API. Access is limited to CEO / admin addresses, proven
 * with a one-time code emailed to that address; the console then holds a
 * signed 2-hour token.
 */
export const Route = createFileRoute("/api/public/admin/moderate")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let raw: Record<string, unknown>;
        try {
          raw = (await request.json()) as Record<string, unknown>;
        } catch {
          return json({ ok: false, message: "Bad request." }, 400);
        }
        const action = str(raw["action"], 32);

        // --- sign in -------------------------------------------------------
        if (action === "login") {
          const email = str(raw["email"], 254).toLowerCase();
          if (await rateLimited(requestIp(request), "admin-ip", 20, 3600000))
            return json({ ok: false, message: "Too many attempts. Try again later." }, 429);
          // Not an administrator: same reply, nothing recorded against the address.
          if (!email || !mayUseMain(email)) return json({ ok: true });
          // Counted per requester, so a stranger cannot use up an admin's tries.
          if (await rateLimited(await requesterKey(email, request), "admin-login", 5, 3600000))
            return json({ ok: false, message: "Too many attempts. Try again later." }, 429);
          const res = await requestEmailCode(email);
          if (!res.ok) return json({ ok: false, message: res.message }, 429);
          return json({ ok: true });
        }

        if (action === "loginVerify") {
          const email = str(raw["email"], 254).toLowerCase();
          const code = str(raw["code"], 10).replace(/\D/g, "");
          if (await rateLimited(await requesterKey(email, request), "admin-verify", 10, 3600000))
            return json({ ok: false, message: "Too many attempts. Try again later." }, 429);
          if (!email || !mayUseMain(email))
            return json({ ok: false, message: "That code didn't work." }, 401);
          const res = await verifyEmailCode(email, code);
          if (!res.ok) return json({ ok: false, message: res.message }, 401);
          return json({ ok: true, token: await issueAdminToken(email), email });
        }

        // --- everything below requires a valid admin token -----------------
        const adminEmail = await adminEmailFromToken(raw["token"]);
        if (!adminEmail || !mayUseMain(adminEmail)) {
          return json({ ok: false, message: "Admin sign-in required." }, 401);
        }
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

        if (action === "list") {
          const status = str(raw["status"], 16) || "open";
          const [reports, blocks] = await Promise.all([
            supabaseAdmin
              .from("content_reports")
              .select("*")
              .eq("status", status)
              .order("created_at", { ascending: false })
              .limit(200),
            supabaseAdmin
              .from("moderation_blocks")
              .select("*")
              .order("created_at", { ascending: false })
              .limit(200),
          ]);
          return json({ ok: true, reports: reports.data ?? [], blocks: blocks.data ?? [] });
        }

        if (action === "act") {
          // decision: hide | remove | dismiss | restore
          const decision = str(raw["decision"], 16);
          const id = str(raw["reportId"], 60);
          const kind = str(raw["kind"], 20);
          const targetId = str(raw["targetId"], 120);
          const build = normalizeBuild(raw["build"], request, adminEmail);

          let upErr: unknown = null;
          if (decision === "hide" || decision === "remove") {
            if (!kind || !targetId) return json({ ok: false, message: "Missing target." }, 400);
            ({ error: upErr } = await supabaseAdmin.from("moderation_blocks").upsert(
              {
                kind,
                target_id: targetId,
                build,
                action: decision === "remove" ? "deleted" : "hidden",
                reason: str(raw["note"], 300) || null,
              },
              { onConflict: "kind,target_id,build" },
            ));
          } else if (decision === "restore") {
            await supabaseAdmin
              .from("moderation_blocks")
              .delete()
              .eq("kind", kind)
              .eq("target_id", targetId)
              .eq("build", build);
          }

          if ((decision === "hide" || decision === "remove") && upErr)
            return json({ ok: false, message: "Could not save that action." }, 500);
          if (id) {
            await supabaseAdmin
              .from("content_reports")
              .update({
                status: decision === "dismiss" ? "dismissed" : "actioned",
                admin_note: str(raw["note"], 300) || null,
                resolved_at: new Date().toISOString(),
              })
              .eq("id", id);
          }
          return json({ ok: true });
        }

        if (action === "deleteAccount") {
          const email = str(raw["email"], 254).toLowerCase();
          if (!email) return json({ ok: false, message: "Missing email." }, 400);
          // Same full routine a student's own deletion uses; nothing is
          // reported as done unless every step finished.
          const { failed } = await deleteAccountEverywhere(email);
          if (failed.length)
            return json(
              {
                ok: false,
                message: `Deletion did not finish (${failed.length} step${failed.length === 1 ? "" : "s"} failed): ${failed.slice(0, 8).join(", ")}`,
                failed,
              },
              500,
            );
          return json({ ok: true });
        }

        return json({ ok: false, message: "Unknown action." }, 400);
      },
    },
  },
});
