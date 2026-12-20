import { createFileRoute } from "@tanstack/react-router";
import { json } from "@/lib/edu-verification.server";
export const Route = createFileRoute("/api/public/verify/status")({
  server: { handlers: { GET: async () => json({ ok: true }) } },
});
