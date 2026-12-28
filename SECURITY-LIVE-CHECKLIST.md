# Security live verification checklist
Branch: security-fix-dec20. Nothing here is live until Aysiah approves merge/publish and each live step.

## Before merge
- [ ] Aysiah taps preview: sign in, browse, feed, events, storefront, messages, share card, settings, logout.
- [ ] Confirm Font B, Awning, purple identity, no marketing lines in app, phone never shown, payment names only.
- [ ] Typecheck, lint, build pass in CI.

## Live dashboard (owner approval, her hands where needed)
- [ ] Set ADMIN_SESSION_SECRET (new, high entropy, separate). Admin fails closed without it.
- [ ] Confirm explicit admin allowlist names only. Domain-wide admin removed in code.
- [ ] Dump live RLS flags, policies, grants, storage buckets/policies. Compare to migration 20261220130000.
- [ ] Apply migration on staging first, test anon/student/founder/admin direct table access, then production.
- [ ] Auth settings: email confirmation, OTP expiry 10 min, password rules, redirect allowlist venduapp.com only, rate limits.
- [ ] Storage message-attachments private, signed URL expiry short, scan setting reviewed.
- [ ] Hosting headers: CSP, HSTS, X-Content-Type-Options, Referrer-Policy, frame protection. Verify live response.
- [ ] Analytics property: consent mode default denied, separate beta/main, withdrawal deletes cookies.
- [ ] SMS provider spend cap, country allowlist, alerts. Webhook secrets set, signature verification tested.
- [ ] Signing keys outside repo, encrypted, two copies. Native app identity single, deep links verified.
- [ ] Backups: export database + storage, test restore on staging.
- [ ] Clean any gamed referral/booking/review records only by owner decision per record.
- [ ] Force sign-out existing sessions if token exposure suspected.

## Launch gate
Anonymous, other-campus student, same-campus student, tester, founder, admin test accounts against every endpoint and direct table. Critical/High closed and live-verified before real students.

## Dec 21 status (owner-approved sets A, B, D, E)
### Lockdown rehearsal on a private test copy (done)
The copy was rebuilt from this project's database history and matched live exactly (264 columns, 32 access rules, same grants).
Before lockdown all of these were ALLOWED for a signed-in student, after lockdown all are BLOCKED:
make self Founder, review without booking, direct booking, self-credited qualified referral, direct message write,
direct deal edit, read seller payment handle before confirmation, direct read of own student record, anonymous reads.
After lockdown: 0 of 30 tables grant anything to app users, all have row security, block table and ban field exist,
the server can still read and write, duplicate referrals and self-blocks are rejected, re-running is safe.

### Live apply steps (waiting for owner's final approval)
1. Bring main into this branch with a real merge first (main holds database update 0008 that this branch's history lacks).
2. Apply `supabase/migrations/20261220130000_security_lockdown_dec20.sql` without its last storage-bucket line
   (the bucket is already private live; the migration tool refuses bucket rows).
3. Re-run the ten tampering checks against live with a test account; confirm 0 tables grant access to app users.
4. Tap through sign-in, feed, storefront, messages, events on the preview.
5. Only then consider publish.

### Six test roles to prepare (not created yet)
| Role | What it needs | Exists today |
|---|---|---|
| Anonymous | no account | yes |
| Same-campus student | a real .edu inbox at campus A, password set | no |
| Other-campus student | a real .edu inbox at campus B, password set | no |
| Tester | test@venduapp.com (demo only, emailed code) | yes |
| Founder | ayshac@venduapp.com with a password | yes |
| Admin | a named company address + ADMIN_SESSION_SECRET set | blocked until the secret is added |

### Stale rows listed for owner decision (nothing deleted)
Student records that the current rules say should not be students: admin@venduapp.com, test@venduapp.com, tests@venduapp.com.
Sign-in accounts with no student record: help@integroservicegroup.com, test@school.edu, test@spelman.edu.

### Still open
- Notice to the old address on email change needs an email-sending service; not set up.
- Build separation relies on the page address; full separation needs a separate address per build.
- Frame/content headers for the app's static pages can only be confirmed on the live address after a publish.


## Dec 21 (evening): backup and rollback plan for the live lockdown — recorded BEFORE applying
Status: lockdown NOT applied yet. Step 1 (bringing main into this branch) must be done as a real merge on the
code host first; the assistant is not permitted to merge or to copy database-history files by hand.

### Live database state right now (read 2026-12-21 18:30 UTC)
- 28 tables, 264 columns, 31 access rules, row security on for every table, 9 database updates applied
  (the newest is main's "comment replies and storefront boost" update, which this branch's history lacks).
- Rows: 6 student records, 3 profiles, 0 storefronts, 0 posts, 0 conversations, 0 messages, 0 deals,
  0 referrals, 0 reviews, 0 bookings. No duplicate referrals or duplicate reports, so the new uniqueness rules will apply cleanly.
- Attachments storage: one bucket, `message-attachments`, PRIVATE (verified). One read rule for conversation participants.
- Direct access still open to app users today: signed-in users on all 28 tables in some form (full read/write on
  students, conversations, messages, deals, bookings, reviews, referrals, events); anonymous users on 24 tables.
- Not present yet: block table, email-change table, ban field, phone-verified field.

### Exact file and version to apply
`supabase/migrations/20261220130000_security_lockdown_dec20.sql` as committed on security-fix-dec20 on 2026-12-21.
Storage line omitted (now commented out inside the file): it only re-set the attachments bucket to private.
The bucket is already private live, and bucket settings are managed by the storage tools; the database update
tool refuses bucket rows and would reject the whole file.

### What changes
- All 28 existing tables: row security kept on; every direct permission removed from anonymous and signed-in
  app users; full access confirmed for the app's server.
- New: `user_blocks` and `email_change_tokens` tables (server-only), `students.banned_at`, `profiles.phone_verified_at`.
- New rules: one referral per referred address; one report per reporter per item per build; a lookup index on verification attempts.
- No rows are changed or deleted. Existing access rules stay in place but stop mattering for app users.
- Published app impact check: the published app's browser code never touches tables directly and its server uses
  the server role everywhere, so it keeps working. One behaviour change: a repeated identical report or referral is now refused.

### Rollback if the app breaks
1. Fast path (no data loss): run `supabase/rollback/20261220130000_security_lockdown_dec20.rollback.sql` as a new
   database update. It puts back the exact 52 permission lines that existed before. The additions are harmless and stay.
2. Last resort: restore the daily backup from before the lockdown (More → Database → Manage → Backups). This also
   reverts all data and structure written after that snapshot; export first. Owner must confirm a backup dated
   before the apply exists — the assistant cannot see the backup list.
3. Storage files are not part of backups or exports.

## Dec 21 18:42 UTC: lockdown APPLIED LIVE (owner-approved)
- Main merged into this branch first (PR #1, no conflicts). Owner confirmed a backup dated 2026-12-21 06:23:07 UTC.
- Applied as database update `0009_security_lockdown_dec20`, storage line omitted (bucket verified private before and after).
- After: 30 tables, row security on all, 0 tables give anything to anonymous or signed-in app users, the app's server has full access on all 30.
  Block table, email-change table, ban field, phone-verified field and the three new rules exist. Row counts unchanged (6 students, 3 profiles).
- Live tampering attempts with a real signed-in session for test@venduapp.com (no account changes) and as anonymous: all refused
  (make self Founder, review without booking, direct booking, self-credited qualified referral, direct message, direct deal edit,
  reading payment handles from deals/storefronts/profiles, reading student records signed-in and anonymous, writing blocks, reading moderation list, anonymous event write).
- App server after lockdown: preview and published site both resolve a campus (reads and writes through the server) and return events.
- Rollback file unchanged: `supabase/rollback/20261220130000_security_lockdown_dec20.rollback.sql`.
- Found and fixed during the tap-through (both builds): the Profile screen showed raw page code instead of the name and buttons.
- Still not done: signed-in student flows after lockdown (needs two confirmed .edu test accounts), block/ban through the app,
  stale rows, admin secret, email provider. Not published, not merged to main.

## Dec 21 19:10 UTC: routing by mode (preview only, not published)
- Root cause of "Integro login in Beta landed on Main": emailed sign-in links return to the site root, which chose the build from a value saved in the browser and fell back to Main when it was missing (new tab, other browser, preview frame).
- Now: root opens Beta unless the address says build=main AND the account is owner/admin. Server refuses Main-page requests from everyone else (`useBeta`). Demo has its own address `/beta/index.html?mode=demo` and its API layer refuses all live calls.
- Checks: `bunx vitest run` (src/test/build-access.test.ts, 5 pass); /tmp browser run of 16 landings; tester live session refused on feed/vendor/profile save from Beta, Main and no page.
- Not tested with real sessions: .edu student (two campuses), Founder, Integro admin. Emailed `?build=main` return link not exercised (needs the owner inbox).

## Dec 21 20:00 UTC: Main hidden from non-owners (preview only, not published)
- Owner decision: owner/admin = ayshac@integroservicegroup.com and ayshac@venduapp.com only. Other company addresses (info@) and addresses in the old settings lists can still sign in to Beta but no longer open Main or the admin console.
- The Main page is no longer a public file. The server hands it out only to a browser holding a 12-hour owner pass, issued after the server proves the signed-in person is an owner/admin; everyone else gets a redirect to Beta. Owner door: sign in, then open `/app`.
- Checks: `bunx vitest run` (9 pass). Server: anonymous, simulated students, real tester session, forged pass -> Main page refused (redirect to Beta); real Founder and Integro sessions -> pass issued, Main page served. Browser: 18 landings + mode labels.
- Fixed on the way: privacy banner script error when a page redirects while loading (both builds).
- Not checked: real .edu students (no confirmed test accounts); behaviour on the published site (not published). The other Main helper files (scripts, styles) are still public; they hold no student data and match Beta's.

## Dec 21 20:20 UTC: named access roster (preview only, not published)
- Only named non-.edu addresses sign in: two owner addresses, admin@venduapp.com (Main + admin console, not Founder), test@/tests@venduapp.com (demo only).
- Removed in code, nothing deleted: info@ and help@integroservicegroup.com, test@school.edu, test@spelman.edu. Domain-wide access and the two old settings lists are no longer read.
- A removed address holding an old saved sign-in is refused by the server and signed out on that device.
- Checks: `bunx vitest run` (15 pass); real check-only sessions for both owners, admin, tester and info@ against the server; sign-in requests for removed/unlisted addresses refused before any email is sent; 25 browser landings.
- Open: admin console still needs the admin secret; admin@venduapp.com needs a working mailbox to receive its sign-in code; real .edu students untested.

## Dec 21 20:27 UTC: stale accounts deleted (owner-approved, live database)
- Deleted with the app's own account-deletion routine (no failed steps): sign-in accounts for info@ and help@integroservicegroup.com, test@school.edu, test@spelman.edu,
  plus the one student record for info@ (id a7f9bdb1-5bdc-4122-a273-f6bc4c2f4e7e, campus fvsu.edu, beta, starter, permanent-access flag on, created 2026-09-12, verified 2026-09-21).
- Inventory before deletion: none of the four had a profile, storefront, post, comment, message, deal, booking, review, referral, report, event, block or file.
- After: 5 sign-in accounts and 5 student records remain, all approved addresses, unchanged. The four addresses stay on the removed list in code, so they cannot sign up again.
- Rollback: the sign-in accounts held nothing and can only be brought back by restoring a database backup from before 20:27 UTC (which also reverts everything written since); the student record can be re-entered from the values above.

## Dec 21 20:45 UTC: admin@venduapp.com removed (owner-approved, live database; code in preview only)
- Reason: the owner has the same access through ayshac@venduapp.com and ayshac@integroservicegroup.com.
- Inventory before deletion: sign-in account (id 2f287611-c861-4841-b64f-fa698c275142, created and last signed in 2026-09-21, 1 session, 1 sign-in token, both from the Dec 21 access checks),
  student record (id c1ceaeb9-ae80-451c-bf38-d7367f76044d, campus fvsu.edu, beta, starter, not founder, no grad year, verified 2026-09-21),
  empty profile (id a9e73a63-64d1-4fd8-b3fe-271b8e0dd7df, created by the Dec 21 access check, no name/photo/bio/phone/payments),
  referral code JMMAC2D (created by the same check, never used), 8 attempt-counter rows.
  No storefront, post, comment, like, message, deal, booking, review, referral, report, event, block, notification or file.
- Deleted with the app's own account-deletion routine (no failed steps), plus 3 attempt-counter rows the refusal retest created.
- Code: the admin list is now empty and admin@venduapp.com is on the removed list (server, sign-in return page, both sign-in screens, v72). It cannot sign in, sign up, open Main or reach the admin console.
- After: 4 sign-in accounts and 4 student records remain (two owner addresses, two testers), unchanged.
- Checks: `bunx vitest run` (16 pass). Server: admin@ password login, code login, code check and sign-up refused before any email is sent; admin-console sign-in sends nothing and its code check is refused.
  Real check-only sessions: both owner addresses get the Main pass, the Main page, Beta profile and live feed; both testers get no pass, are redirected from Main and refused the live feed. Anonymous /beta, /main/index.html and /app all end on Beta with no page errors.
- Rollback: restore admin@venduapp.com in `ADMIN_EMAILS` and take it off `REMOVED_EMAILS` (one commit to revert); the account would then be recreated at its next sign-in. The old empty records can be re-entered from the values above or restored from a backup taken before 20:43 UTC.
- Still open: admin console needs the admin secret; real .edu students untested; not published, not merged to main.

## Dec 22 16:10 UTC: password rule and sign-in email limit (preview only)
- Password rule is now 8 to 72 characters with a letter, a number and a symbol, the same on the server and on every screen (sign-up, set/change, sign-in). Older passwords that do not meet it are sent to "Forgot your password".
- The 5-an-hour email limit now counts only emails actually requested for that address. Before, every like, post or login in the last hour counted, so an active student was refused a sign-in email.
- The server check left two attempt-counter rows for a made-up address (nobody-check@fvsu.edu); no account was created.

## Dec 28 16:25 UTC: selected security issues (preview only, v73)
- Sign-in, code-check, sign-in email and admin sign-in limits are counted per requester (hashed address + network), plus a per-network cap. A stranger typing someone else's email only uses up their own tries. No email or network address is stored in the counter.
- Looking up whether an address is verified no longer marks that account as active; activity is recorded only after a proven sign-in.
- Storefront and viewed-profile screens (Beta and Main) escape every stored value; picture addresses with quotes, brackets or spaces are refused on save, on read and on screen.
- Account deletion and email moves find a person's conversations with exact matches on each participant column, never a hand-built filter.
- Private message attachments are sent by the server to the signed-in participant on each open. No shareable link is issued any more, so a banned account loses access at once.
- Not checked: opening an attachment inside the phone-app shell, and a real ban, because there is no confirmed student test account.
