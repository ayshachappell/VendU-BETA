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
