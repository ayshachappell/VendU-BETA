<!-- LOVABLE:BEGIN -->
> [!IMPORTANT]
> This project is connected to [Lovable](https://lovable.dev). Avoid rewriting
> published git history — force pushing, or rebasing/amending/squashing commits
> that are already pushed — as it rewrites history on Lovable's side and the
> user will likely lose their project history.
>
> Commits you push to the connected branch sync back to Lovable and show up in
> the editor, so keep the branch in a working state.
<!-- LOVABLE:END -->

- Moderation block-list reads require a verified user session because moderation decisions are private.
- Verification-status polling requires a short-lived server-signed token bound to the email request.
- The build (main/beta) of a request comes from the server setting or the page address, with the body only as fallback, because the browser must not choose it; pass `request` to `normalizeBuild`.
- Whole-account deletion and email moves live only in `src/lib/account-data.server.ts` and report failed steps, so self-service and admin can never diverge or hide a partial result.
- API responses never carry another user's email; use the profile id (`peerId`, `ownerId`, `authorId`), because emails are private.
- Generated Lovable Cloud files (`src/integrations/supabase/**`) are excluded from lint and formatting rather than edited.
- Main is owner/admin only: `normalizeBuild` returns Main only for a proven owner (after `requireStudent`, or with the email passed) and `mainLockedResponse` refuses Main-page requests from anyone else, because the browser redirect alone is not a gate.
- The Main page lives in `src/main-app/index.html` and is served only by `src/routes/main/$.ts` to a browser holding the owner pass (`src/lib/main-pass.server.ts`); never put it under `public/`, because a public file cannot be hidden from non-owners.
- Non-.edu access is a named roster in `src/lib/edu-verification.server.ts` (`OWNER_ADMIN_EMAILS`, `ADMIN_EMAILS`, `TESTER_EMAILS`, `REMOVED_EMAILS`), enforced by `normalizeAccessEmail` and `mayUseMain`; never grant access by domain or by a settings list, because access is for named people only.
- The sample (demo) version is chosen only by its address (`?mode=demo`), and `request()` in `vendu-api.js` refuses every live call there, so demo can never read or save live data and no saved browser value can switch modes.
- A pressed sign-in link signs in the place that asked for it: `/api/public/verify/confirm` and `/link` return `waiting`, and `signsInHere` in `src/lib/vendu-magic-link.ts` decides, because the app, home-screen app and each browser keep separate sessions.
