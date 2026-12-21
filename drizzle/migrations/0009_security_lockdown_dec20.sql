-- Dec 20 2026 security lockdown. Apply only after live RLS/grants dump review.
-- Server (service role) owns writes. Clients get no direct table access.
do $$
declare t text;
begin
  foreach t in array array[
    'students','verification_attempts','bookings','reviews','referrals','referral_codes',
    'campuses','campus_event_feeds','events_cache','user_roles','content_reports','moderation_blocks',
    'campus_events','event_interests','event_notifications','profiles','vendors','vendor_services',
    'vendor_photos','posts','post_likes','post_comments','conversations','conversation_messages',
    'conversation_reads','conversation_hides','message_notifications','message_transactions'
  ] loop
    if to_regclass('public.'||t) is not null then
      execute format('alter table public.%I enable row level security', t);
      execute format('revoke all on table public.%I from anon, authenticated', t);
      execute format('grant all on table public.%I to service_role', t);
    end if;
  end loop;
end $$;

-- Message tables recorded in code if live creation was dashboard-only.
create table if not exists public.conversations (
  id uuid primary key default gen_random_uuid(), build text not null default 'main',
  participant_a_email text not null, participant_a_name text,
  participant_b_email text not null, participant_b_name text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  check (participant_a_email <> participant_b_email)
);
create table if not exists public.conversation_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  sender_email text not null, body text, attachment jsonb,
  created_at timestamptz not null default now()
);
create table if not exists public.conversation_reads (
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  student_email text not null, last_read_at timestamptz not null default now(),
  primary key (conversation_id, student_email)
);
create table if not exists public.conversation_hides (
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  student_email text not null, hidden_at timestamptz not null default now(),
  primary key (conversation_id, student_email)
);
create table if not exists public.message_notifications (
  id uuid primary key default gen_random_uuid(), recipient_email text not null,
  conversation_id uuid references public.conversations(id) on delete cascade,
  body text, created_at timestamptz not null default now(), read_at timestamptz
);
create table if not exists public.message_transactions (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid references public.conversations(id) on delete cascade,
  buyer_email text not null, seller_email text not null, booking_ref text,
  title text, meet_at timestamptz, payment_methods jsonb not null default '{}'::jsonb,
  state text not null default 'proposed', created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists public.user_blocks (
  blocker_email text not null, blocked_email text not null,
  created_at timestamptz not null default now(),
  primary key (blocker_email, blocked_email), check (blocker_email <> blocked_email)
);
create table if not exists public.email_change_tokens (
  token_hash text primary key, old_email text not null, new_email text not null,
  expires_at timestamptz not null, used_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.students add column if not exists banned_at timestamptz;

do $$
declare t text;
begin
  foreach t in array array['conversations','conversation_messages','conversation_reads','conversation_hides','message_notifications','message_transactions','user_blocks','email_change_tokens'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from anon, authenticated', t);
    execute format('grant all on table public.%I to service_role', t);
  end loop;
end $$;

-- Anti-gaming uniqueness (guarded: skip if duplicates must be cleaned first, reported in checklist)
create unique index if not exists referrals_referred_email_uidx on public.referrals(referred_email);
create unique index if not exists content_reports_dedupe_uidx on public.content_reports(reporter_email, kind, target_id, build);
create index if not exists verification_attempts_email_kind_created_idx on public.verification_attempts(email, kind, created_at desc);

-- Storage: private bucket, service-role only (policies reviewed live before apply)
-- OMITTED for the live apply on 2026-12-21 (owner-approved): the bucket was verified private live beforehand,
-- and bucket settings are managed by the storage tools, not by database updates.
-- insert into storage.buckets (id, name, public) values ('message-attachments','message-attachments',false)
-- on conflict (id) do update set public = false;
alter table public.profiles add column if not exists phone_verified_at timestamptz;
