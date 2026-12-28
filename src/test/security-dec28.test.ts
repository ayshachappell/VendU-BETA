import { describe, expect, it } from "vitest";
import { requesterKeyFrom } from "@/lib/edu-verification.server";
import { cleanUrl } from "@/lib/vendu-core.server";

describe("sign-in attempt limits are counted per requester", () => {
  it("a stranger's tries never count against the same address from elsewhere", async () => {
    const victim = await requesterKeyFrom("student@fvsu.edu", "203.0.113.5");
    const stranger = await requesterKeyFrom("student@fvsu.edu", "198.51.100.9");
    expect(stranger).not.toBe(victim);
  });
  it("the same person keeps one counter, and it holds no email or network address", async () => {
    const a = await requesterKeyFrom("Student@FVSU.edu ", "203.0.113.5");
    const b = await requesterKeyFrom("student@fvsu.edu", "203.0.113.5");
    expect(a).toBe(b);
    expect(a).not.toContain("fvsu");
    expect(a).not.toContain("203.0.113.5");
  });
});

describe("stored picture addresses cannot carry page code", () => {
  it("keeps a normal picture address", () => {
    expect(cleanUrl("https://cdn.example.com/a/b.png?x=1")).toBe(
      "https://cdn.example.com/a/b.png?x=1",
    );
    expect(cleanUrl("data:image/png;base64,iVBORw0KGgo=")).toBe(
      "data:image/png;base64,iVBORw0KGgo=",
    );
  });
  it("refuses quotes, brackets, spaces and non-https addresses", () => {
    for (const bad of [
      'https://x.com/a.png" onerror="alert(1)',
      "https://x.com/a.png' onmouseover='x",
      "https://x.com/a.png><script>alert(1)</script>",
      'https://x.com/a.png");background:url(javascript:alert(1)',
      "https://x.com/a b.png",
      "javascript:alert(1)",
      'data:image/png;base64,AAAA" onerror="x',
      "http://x.com/a.png",
    ])
      expect(cleanUrl(bad)).toBeNull();
  });
});
