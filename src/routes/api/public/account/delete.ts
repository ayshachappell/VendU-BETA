import { createFileRoute } from "@tanstack/react-router";
import { json, requireStudent } from "@/lib/edu-verification.server";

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
        const email = auth.email;

        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { data: ownedEvents } = await supabaseAdmin
          .from("campus_events")
          .select("id")
          .eq("creator_email", email);
        const ownedEventIds = (ownedEvents ?? []).map((event) => event.id);
        const { data: conversations } = await supabaseAdmin
          .from("conversations")
          .select("id")
          .or(
            'participant_a_email.eq."' +
              email.replace(/"/g, "") +
              '",participant_b_email.eq."' +
              email.replace(/"/g, "") +
              '"',
          );
        const conversationIds = (conversations ?? []).map((conversation) => conversation.id);
        if (conversationIds.length) {
          const { data: attachments } = await supabaseAdmin
            .from("conversation_messages")
            .select("attachment")
            .in("conversation_id", conversationIds);
          const paths = (attachments ?? [])
            .map((row) => (row.attachment as { path?: string } | null)?.path)
            .filter((path): path is string => !!path);
          if (paths.length) await supabaseAdmin.storage.from("message-attachments").remove(paths);
        }
        const results = await Promise.all([
          supabaseAdmin.from("bookings").delete().eq("student_email", email),
          supabaseAdmin.from("reviews").delete().eq("student_email", email),
          supabaseAdmin.from("referrals").delete().eq("referred_email", email),
          supabaseAdmin.from("verification_attempts").delete().eq("email", email),
          supabaseAdmin.from("event_interests").delete().eq("student_email", email),
          supabaseAdmin.from("event_notifications").delete().eq("recipient_email", email),
          supabaseAdmin.from("event_notifications").delete().eq("actor_email", email),
          supabaseAdmin.from("message_notifications").delete().eq("recipient_email", email),
          supabaseAdmin.from("conversations").delete().eq("participant_a_email", email),
          supabaseAdmin.from("conversations").delete().eq("participant_b_email", email),
        ]);
        if (ownedEventIds.length) {
          const results = await Promise.all([
            supabaseAdmin.from("event_interests").delete().in("event_id", ownedEventIds),
            supabaseAdmin.from("event_notifications").delete().in("event_id", ownedEventIds),
          ]);
          await supabaseAdmin.from("campus_events").delete().in("id", ownedEventIds);
        }
        const extra = await Promise.all([
          supabaseAdmin.from("profiles").delete().eq("email", email),
          supabaseAdmin.from("vendors").delete().eq("owner_email", email),
          supabaseAdmin.from("posts").delete().eq("author_email", email),
          supabaseAdmin.from("post_likes").delete().eq("student_email", email),
          supabaseAdmin.from("post_comments").delete().eq("student_email", email),
          supabaseAdmin.from("referral_codes").delete().eq("email", email),
          supabaseAdmin.from("content_reports").delete().eq("reporter_email", email),
          supabaseAdmin.from("message_transactions").delete().eq("buyer_email", email),
          supabaseAdmin.from("message_transactions").delete().eq("seller_email", email),
        ]);
        const { error: stuErr } = await supabaseAdmin.from("students").delete().eq("email", email);
        const failed = [...results, ...extra].some((r: any) => r?.error) || !!stuErr;
        if (failed)
          return json(
            {
              ok: false,
              message: "Deletion did not finish. Contact support so we can complete it.",
            },
            500,
          );
        try {
          const { data: users } = await (supabaseAdmin as any).auth.admin.listUsers({
            perPage: 1000,
          });
          const u = users?.users?.find((x: any) => String(x.email || "").toLowerCase() === email);
          if (u) await (supabaseAdmin as any).auth.admin.deleteUser(u.id);
        } catch {}
        return json({ ok: true, deleted: true });
      },
    },
  },
});
