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
  const staff = e === "ayshac@venduapp.com" || e === "ayshac@integroservicegroup.com";
  if (e === "test@venduapp.com" || e === "tests@venduapp.com")
    return { build: "beta", base: "/beta/index.html?mode=demo" };
  if (build === "main" && staff) return { build: "main", base: "/main/index.html" };
  return { build: "beta", base: "/beta/index.html" };
}

export type LinkFrom = "app" | "home" | "web";

/** The address on the waiting ticket this browser holds, if it asked for a link. */
export function ticketEmail(ticket: string | null): string | null {
  try {
    const part = (ticket ?? "").split(".")[0];
    if (!part) return null;
    const payload = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/"))) as {
      email?: unknown;
    };
    return typeof payload.email === "string" ? payload.email.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Sign-in happens where it was asked for. A pressed link signs in the browser
 * it opened in only when that browser asked for it, or when nothing is
 * waiting for it (for example a school-email change). Otherwise the place
 * that asked is signed in and this page only says where to go back to.
 */
export function signsInHere(input: {
  linkEmail: string;
  ticketEmail: string | null;
  waiting: LinkFrom | null;
}): boolean {
  if (input.ticketEmail && input.ticketEmail === input.linkEmail.trim().toLowerCase()) return true;
  return input.waiting === null;
}

function heldTicketEmail(): string | null {
  try {
    return ticketEmail(localStorage.getItem("vendu_verify_lookup"));
  } catch {
    return null;
  }
}

function waitingFrom(raw: unknown): LinkFrom | null {
  return raw === "app" || raw === "home" || raw === "web" ? raw : null;
}

export type Elsewhere = { from: LinkFrom; signInHere: () => void };

/** Returns true when the URL was a verification return and it is being handled.
 *  `onElsewhere` is called when the sign-in belongs to another app or browser. */
export function handleMagicLinkReturn(onElsewhere?: (e: Elsewhere) => void): boolean {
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

  const settle = (email: string, waiting: LinkFrom | null, forward?: string) => {
    if (!onElsewhere || !waiting || signsInHere({ linkEmail: email, ticketEmail: heldTicketEmail(), waiting })) {
      unlock(email, forward);
      return;
    }
    // Keep the one-time sign-in out of the address bar while the page waits.
    try {
      window.history.replaceState(null, "", window.location.pathname);
    } catch {
      /* ignore */
    }
    onElsewhere({ from: waiting, signInHere: () => unlock(email, forward) });
  };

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
        .then((r) => r.json() as Promise<{ waiting?: unknown }>)
        .then((r) => settle(email, waitingFrom(r?.waiting), forward))
        .catch(() => unlock(email, forward));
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
      .then((r) => r.json() as Promise<{ ok?: boolean; email?: string; waiting?: unknown }>)
      .then((r) => {
        if (r?.ok && r.email) settle(r.email, waitingFrom(r.waiting));
        else window.location.replace(`${base}?verify=expired`);
      })
      .catch(() => window.location.replace(`${base}?verify=expired`));
    return true;
  }

  window.location.replace(`${base}?verify=expired`);
  return true;
}
