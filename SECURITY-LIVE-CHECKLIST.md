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

