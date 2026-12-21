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
