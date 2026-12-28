import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { handleMagicLinkReturn, type Elsewhere } from "@/lib/vendu-magic-link";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "The VendU App Beta — Campus Marketplace for Students" },
      {
        name: "description",
        content:
          "Join The VendU App beta: sell your stuff, book a service and get paid on your campus marketplace.",
      },
      { property: "og:title", content: "The VendU App Beta — Campus Marketplace for Students" },
      {
        property: "og:description",
        content: "Sell your stuff, book a service, get paid — on your campus.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: MainRedirect,
});

function MainRedirect() {
  const [elsewhere, setElsewhere] = useState<Elsewhere | null>(null);
  useEffect(() => {
    // A verification link lands here first — consume the token before leaving.
    if (handleMagicLinkReturn(setElsewhere)) return;
    window.location.replace("/beta/index.html");
  }, []);
  /* The link was asked for somewhere else (the app, or another browser): that
     place is signed in, not this one. */
  if (elsewhere) {
    const inApp = elsewhere.from !== "web";
    return (
      <main
        className="flex min-h-screen items-center justify-center px-6 text-center"
        style={{ backgroundColor: "#331174", color: "#ffffff" }}
      >
        <div className="max-w-sm">
          <h1 className="text-2xl font-bold">You&rsquo;re confirmed ✓</h1>
          <p className="mt-3 text-base">
            {inApp
              ? "Go back to The VendU App where you started. It opens by itself in a few seconds."
              : "Go back to the browser where you started. It opens by itself in a few seconds."}
          </p>
          <p className="mt-2 text-sm opacity-80">You can close this page.</p>
          <button
            type="button"
            onClick={elsewhere.signInHere}
            className="mt-8 inline-flex min-h-11 items-center px-3 text-sm font-semibold underline"
            style={{ color: "#ffffff" }}
          >
            {inApp ? "Can\u2019t get back to the app? Sign in here instead" : "Sign in here instead"}
          </button>
        </div>
      </main>
    );
  }
  return (
    <main
      className="flex min-h-screen items-center justify-center px-6 text-center"
      style={{ backgroundColor: "#331174", color: "#ffffff" }}
    >
      <div>
        <p className="text-sm opacity-80">Opening The VendU App…</p>
        <a
          href="/beta/index.html"
          className="mt-3 inline-block text-sm font-semibold underline"
          style={{ color: "#ffffff" }}
        >
          Tap here if nothing happens
        </a>
      </div>
    </main>
  );
}
