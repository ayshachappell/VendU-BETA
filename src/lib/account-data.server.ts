/** Whole-account operations shared by self-service and the admin console:
 *  permanent deletion and moving an account to a new school email.
 *  Server-only. Every step reports failure instead of hiding it. */

type Row = Record<string, unknown>;
type Result = { data: Row[] | null; error: { code?: string; message?: string } | null };
type Query = PromiseLike<Result> & {
  eq(column: string, value: string): Query;
  in(column: string, values: string[]): Query;
  or(filter: string): Query;
};
type Loose = {
  from(table: string): {
    select(columns: string): Query;
    delete(): Query;
    update(values: Row): Query;
  };
};

/** Tables added by the Dec 20 lockdown may not exist yet; that is not a failure. */
function missingTable(error: Result["error"]): boolean {
  const code = String(error?.code ?? "");
  return code === "42P01" || code === "PGRST205";
}

async function db(): Promise<Loose> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin as unknown as Loose;
}

/** The two columns that can name a person in a conversation. Each is matched
 *  with an exact comparison, never a hand-built filter string, so no character
 *  in an address can widen the match to someone else's conversations. */
const PARTICIPANT_COLUMNS = ["participant_a_email", "participant_b_email"] as const;

/** Find and remove the sign-in account for an address. */
async function deleteSignIn(email: string): Promise<boolean> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) return false;
    const users = data?.users ?? [];
    const hit = users.find((u) => String(u.email ?? "").toLowerCase() === email);
    if (hit) {
      const { error: delErr } = await supabaseAdmin.auth.admin.deleteUser(hit.id);
      return !delErr;
    }
    if (users.length < 1000) return true; // no sign-in account left to remove
  }
  return false;
}

/**
 * Permanently delete everything stored for one account. Returns the list of
 * steps that did not finish; an empty list means the account is fully gone.
 */
export async function deleteAccountEverywhere(rawEmail: string): Promise<{ failed: string[] }> {
  const email = String(rawEmail ?? "")
    .trim()
    .toLowerCase();
  const failed: string[] = [];
  if (!email) return { failed: ["account"] };
  const d = await db();

  const step = async (label: string, query: Query) => {
    try {
      const { error } = await query;
      if (error && !missingTable(error)) failed.push(label);
    } catch {
      failed.push(label);
    }
  };
  const ids = async (label: string, query: Query): Promise<string[]> => {
    try {
      const { data, error } = await query;
      if (error) {
        if (!missingTable(error)) failed.push(label);
        return [];
      }
      return (data ?? []).map((r) => String(r["id"] ?? "")).filter(Boolean);
    } catch {
      failed.push(label);
      return [];
    }
  };

  const [eventIds, conversationsA, conversationsB, vendorIds] = await Promise.all([
    ids("events lookup", d.from("campus_events").select("id").eq("creator_email", email)),
    ids("messages lookup", d.from("conversations").select("id").eq(PARTICIPANT_COLUMNS[0], email)),
    ids("messages lookup", d.from("conversations").select("id").eq(PARTICIPANT_COLUMNS[1], email)),
    ids("storefront lookup", d.from("vendors").select("id").eq("owner_email", email)),
  ]);
  const conversationIds = [...new Set([...conversationsA, ...conversationsB])];

  // Private attachments first, while the message rows still name them.
  if (conversationIds.length) {
    try {
      const { data, error } = await d
        .from("conversation_messages")
        .select("attachment")
        .in("conversation_id", conversationIds);
      if (error) failed.push("message attachments");
      const paths = (data ?? [])
        .map((r) => (r["attachment"] as { path?: string } | null)?.path)
        .filter((p): p is string => !!p);
      if (paths.length) {
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { error: rmErr } = await supabaseAdmin.storage
          .from("message-attachments")
          .remove(paths);
        if (rmErr) failed.push("message attachments");
      }
    } catch {
      failed.push("message attachments");
    }
  }

  // Rows that hang off this account's conversations, events and storefront.
  if (conversationIds.length) {
    await Promise.all(
      [
        "message_notifications",
        "message_transactions",
        "conversation_messages",
        "conversation_reads",
        "conversation_hides",
      ].map((t) => step(t, d.from(t).delete().in("conversation_id", conversationIds))),
    );
    await step("conversations", d.from("conversations").delete().in("id", conversationIds));
  }
  if (eventIds.length) {
    await Promise.all([
      step("event_interests", d.from("event_interests").delete().in("event_id", eventIds)),
      step("event_notifications", d.from("event_notifications").delete().in("event_id", eventIds)),
      step("event posts", d.from("posts").delete().in("event_id", eventIds)),
    ]);
    await step("campus_events", d.from("campus_events").delete().in("id", eventIds));
  }
  if (vendorIds.length) {
    await Promise.all([
      step("vendor_photos", d.from("vendor_photos").delete().in("vendor_id", vendorIds)),
      step("storefront posts", d.from("posts").delete().in("vendor_id", vendorIds)),
      step("storefront bookings", d.from("bookings").delete().in("vendor_id", vendorIds)),
      step("storefront reviews", d.from("reviews").delete().in("vendor_id", vendorIds)),
    ]);
    await step("vendor_services", d.from("vendor_services").delete().in("vendor_id", vendorIds));
  }

  // Rows keyed by the account's own address.
  const byEmail: Array<[string, string]> = [
    ["bookings", "student_email"],
    ["bookings", "vendor_email"],
    ["reviews", "student_email"],
    ["referrals", "referred_email"],
    ["verification_attempts", "email"],
    ["event_interests", "student_email"],
    ["event_notifications", "recipient_email"],
    ["event_notifications", "actor_email"],
    ["message_notifications", "recipient_email"],
    ["message_transactions", "buyer_email"],
    ["message_transactions", "seller_email"],
    ["conversation_reads", "reader_email"],
    ["conversation_hides", "user_email"],
    ["post_likes", "student_email"],
    ["post_comments", "student_email"],
    ["posts", "author_email"],
    ["content_reports", "reporter_email"],
    ["user_blocks", "blocker_email"],
    ["user_blocks", "blocked_email"],
    ["email_change_tokens", "old_email"],
    ["referral_codes", "email"],
    ["vendors", "owner_email"],
    ["profiles", "email"],
  ];
  for (const [table, column] of byEmail)
    await step(`${table}.${column}`, d.from(table).delete().eq(column, email));

  await step("students", d.from("students").delete().eq("email", email));

  if (!failed.length) {
    try {
      if (!(await deleteSignIn(email))) failed.push("sign-in account");
    } catch {
      failed.push("sign-in account");
    }
  }
  return { failed };
}

/**
 * Move an account from one verified school email to another: the account
 * record, profile, storefront, posts, bookings, reviews, events, and every
 * conversation, message and deal. Returns the steps that did not finish.
 */
export async function moveAccountEmail(
  previous: string,
  email: string,
  domain: string,
): Promise<{ failed: string[] }> {
  const failed: string[] = [];
  const d = await db();
  const step = async (label: string, query: Query) => {
    try {
      const { error } = await query;
      if (error && !missingTable(error)) failed.push(label);
    } catch {
      failed.push(label);
    }
  };
  const now = new Date().toISOString();

  await step(
    "students",
    d
      .from("students")
      .update({ email, school_domain: domain, last_active_at: now })
      .eq("email", previous),
  );
  if (failed.length) return { failed }; // nothing else moves unless the account did

  await step(
    "profiles",
    d.from("profiles").update({ email, campus_domain: domain }).eq("email", previous),
  );
  await step(
    "vendors",
    d
      .from("vendors")
      .update({ owner_email: email, campus_domain: domain })
      .eq("owner_email", previous),
  );
  await step(
    "posts",
    d
      .from("posts")
      .update({ author_email: email, campus_domain: domain })
      .eq("author_email", previous),
  );
  await step(
    "campus_events",
    d.from("campus_events").update({ creator_email: email, domain }).eq("creator_email", previous),
  );

  // Conversations keep their two people in sorted order, so re-sort each pair.
  try {
    const found = await Promise.all(
      PARTICIPANT_COLUMNS.map((column) =>
        d
          .from("conversations")
          .select(
            "id,participant_a_email,participant_b_email,participant_a_name,participant_b_name",
          )
          .eq(column, previous),
      ),
    );
    if (found.some((r) => r.error)) failed.push("conversations");
    const seen = new Set<string>();
    const rows = found
      .flatMap((r) => r.data ?? [])
      .filter((c) => {
        const id = String(c["id"] ?? "");
        if (!id || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
    for (const c of rows) {
      const a = String(c["participant_a_email"] ?? "").toLowerCase();
      const b = String(c["participant_b_email"] ?? "").toLowerCase();
      const people = [
        { email: a === previous ? email : a, name: c["participant_a_name"] ?? null },
        { email: b === previous ? email : b, name: c["participant_b_name"] ?? null },
      ].sort((x, y) => (x.email < y.email ? -1 : x.email > y.email ? 1 : 0));
      const first = people[0];
      const second = people[1];
      if (!first || !second) continue;
      await step(
        "conversations",
        d
          .from("conversations")
          .update({
            participant_a_email: first.email,
            participant_a_name: first.name,
            participant_b_email: second.email,
            participant_b_name: second.name,
          })
          .eq("id", String(c["id"])),
      );
    }
  } catch {
    failed.push("conversations");
  }

  const simple: Array<[string, string]> = [
    ["conversation_messages", "sender_email"],
    ["conversation_reads", "reader_email"],
    ["conversation_hides", "user_email"],
    ["message_notifications", "recipient_email"],
    ["message_transactions", "buyer_email"],
    ["message_transactions", "seller_email"],
    ["referral_codes", "email"],
    ["post_likes", "student_email"],
    ["post_comments", "student_email"],
    ["bookings", "student_email"],
    ["bookings", "vendor_email"],
    ["reviews", "student_email"],
    ["referrals", "referred_email"],
    ["event_interests", "student_email"],
    ["event_notifications", "recipient_email"],
    ["event_notifications", "actor_email"],
    ["content_reports", "reporter_email"],
    ["user_blocks", "blocker_email"],
    ["user_blocks", "blocked_email"],
    // A moderated account stays moderated under its new address.
    ["moderation_blocks", "target_id"],
  ];
  for (const [table, column] of simple)
    await step(
      `${table}.${column}`,
      d
        .from(table)
        .update({ [column]: email })
        .eq(column, previous),
    );

  return { failed };
}
