/** Handles the emailed verification link when it lands on the site root.
 *  Works on desktop browsers and mobile in-app email browsers alike. */

const STUDENT_KEY = { main: "vendu_student_v1", beta: "vendu_beta_student_v1" } as const;

type Build = keyof typeof STUDENT_KEY;

function emailFromJwt(token: string): string | null {
  try {
    const payload = JSON.parse(
      atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")),
    ) as { email?: string };
    return payload.email ?? null;
  } catch {
    return null;
  }
}

/** Which build the link asked for, read from the address only (never from a
 *  value saved in the browser). Anything but an explicit build=main is Beta. */
function targetBuild(params: URLSearchParams): Build {
  return params.get("build") === "main" ? "main" : "beta";
}

/** Page to open for this person. Main is owner/admin only (the server
 *  enforces it too); tester addresses open the sample version of Beta. */
function landingFor(build: Build, email: string): { build: Build; base: string } {
  const e = email.trim().toLowerCase();
  const staff =
    e === "ayshac@venduapp.com" ||
    e === "ayshac@integroservicegroup.com" ||
    e === "admin@venduapp.com";
  if (e === "test@venduapp.com" || e === "tests@venduapp.com")
    return { build: "beta", base: "/beta/index.html?mode=demo" };
  if (build === "main" && staff) return { build: "main", base: "/main/index.html" };
  return { build: "beta", base: "/beta/index.html" };
}

/** Returns true when the URL was a verification return and navigation started. */
export function handleMagicLinkReturn(): boolean {
  if (typeof window === "undefined") return false;
  const hash = new URLSearchParams((window.location.hash || "").replace(/^#/, ""));
  const query = new URLSearchParams(window.location.search);
  const token = hash.get("access_token");
  const tokenHash = query.get("token_hash") ?? hash.get("token_hash");
  const code = query.get("code");
  const error =
    hash.get("error") ?? hash.get("error_code") ?? query.get("error") ?? query.get("error_code");
  if (!token && !tokenHash && !code && !error) return false;

  const build = targetBuild(query.has("build") ? query : hash);
  const base = `/${build}/index.html`;

  const unlock = (email: string, forward?: string) => {
    const to = landingFor(build, email);
    try {
      localStorage.setItem(
        STUDENT_KEY[to.build],
        JSON.stringify({ email, at: Date.now(), build: to.build }),
      );
    } catch {
      /* storage blocked */
    }
    window.location.replace(`${to.base}#verified${forward ? `&${forward}` : ""}`);
  };

  if (token) {
    const email = emailFromJwt(token);
    if (email) {
      // Forward the tokens to the build so it can save a signed session.
      const forward = new URLSearchParams({
        access_token: token,
        refresh_token: hash.get("refresh_token") ?? "",
        expires_at: hash.get("expires_at") ?? "",
      }).toString();
      // Record it server-side too, so the device that requested the link can
      // unlock even when the email opened in a different browser.
      void fetch("/api/public/verify/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, build }),
      })
        .catch(() => undefined)
        .finally(() => unlock(email, forward));
      return true;
    }
  }

  if (tokenHash || code) {
    void fetch("/api/public/verify/link", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token_hash: tokenHash,
        type: query.get("type") ?? hash.get("type") ?? undefined,
        code,
        build,
      }),
    })
      .then((r) => r.json() as Promise<{ ok?: boolean; email?: string }>)
      .then((r) => {
        if (r?.ok && r.email) unlock(r.email);
        else window.location.replace(`${base}?verify=expired`);
      })
      .catch(() => window.location.replace(`${base}?verify=expired`));
    return true;
  }

  window.location.replace(`${base}?verify=expired`);
  return true;
}
