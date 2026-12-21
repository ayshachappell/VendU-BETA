import { createFileRoute } from "@tanstack/react-router";
import { mainPassEmail, toBeta } from "@/lib/main-pass.server";

/** The Main page. Owner/admin only: the page itself is handed out only to a
 *  browser the server has proven belongs to an owner/admin. Everyone else,
 *  signed in or not, is sent to Beta and never receives the page. */
async function gate(request: Request, rest: string): Promise<Response> {
  if (rest !== "" && rest !== "index.html") return toBeta(request);
  if (process.env["VENDU_BUILD"] !== "main" && !(await mainPassEmail(request)))
    return toBeta(request);
  const page = await import("@/main-app/index.html?raw");
  return new Response(page.default, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store",
      "X-Robots-Tag": "noindex",
    },
  });
}

export const Route = createFileRoute("/main/$")({
  server: {
    handlers: {
      GET: ({ request, params }) => gate(request, params._splat ?? ""),
      HEAD: ({ request, params }) => gate(request, params._splat ?? ""),
    },
  },
});
