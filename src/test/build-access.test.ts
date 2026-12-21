import { describe, expect, it } from "vitest";
import {
  CEO_EMAILS,
  mainLockedResponse,
  mayUseMain,
  normalizeBuild,
} from "@/lib/edu-verification.server";

const from = (page: string | null) =>
  new Request("http://site.test/api/public/feed", {
    method: "POST",
    headers: page ? { referer: `http://site.test${page}` } : {},
  });

const STUDENT = "student@fvsu.edu";
const OTHER_CAMPUS = "student@spelman.edu";
const TESTER = "test@venduapp.com";
const INTEGRO = CEO_EMAILS[0] ?? "";
const FOUNDER = "ayshac@venduapp.com";

describe("Main is owner/admin only", () => {
  it("only company owner/admin addresses may use Main", () => {
    expect(mayUseMain(STUDENT)).toBe(false);
    expect(mayUseMain(OTHER_CAMPUS)).toBe(false);
    expect(mayUseMain(TESTER)).toBe(false);
    expect(mayUseMain(null)).toBe(false);
    expect(mayUseMain(INTEGRO)).toBe(true);
    expect(mayUseMain(FOUNDER)).toBe(true);
  });

  it("only the two named owner/admin addresses count, not the whole company", () => {
    expect(INTEGRO).toBe("ayshac@integroservicegroup.com");
    expect(mayUseMain("info@integroservicegroup.com")).toBe(false);
    expect(mayUseMain("help@integroservicegroup.com")).toBe(false);
    expect(mayUseMain("someone@integroservicegroup.com")).toBe(false);
    expect(mayUseMain("tests@venduapp.com")).toBe(false);
  });

  it("a student is always placed on Beta, whatever the page or body says", () => {
    for (const email of [STUDENT, OTHER_CAMPUS, TESTER]) {
      expect(normalizeBuild("main", from("/main/index.html"), email)).toBe("beta");
      expect(normalizeBuild("main", from(null), email)).toBe("beta");
      expect(normalizeBuild("main", from("/beta/index.html"), email)).toBe("beta");
    }
  });

  it("a caller nobody has verified is on Beta", () => {
    expect(normalizeBuild("main", from("/main/index.html"))).toBe("beta");
    expect(normalizeBuild(undefined, from(null))).toBe("beta");
  });

  it("the owner stays in the build of the page she is on", () => {
    for (const email of [INTEGRO, FOUNDER]) {
      expect(normalizeBuild("beta", from("/main/index.html"), email)).toBe("main");
      expect(normalizeBuild("main", from("/beta/index.html"), email)).toBe("beta");
      expect(normalizeBuild(undefined, from(null), email)).toBe("beta");
    }
  });

  it("requests from a Main page are refused for everyone but the owner", async () => {
    for (const email of [STUDENT, OTHER_CAMPUS, TESTER, null]) {
      const res = mainLockedResponse(from("/main/index.html"), email);
      expect(res?.status).toBe(403);
      expect(((await res!.json()) as { useBeta?: boolean }).useBeta).toBe(true);
    }
    expect(mainLockedResponse(from("/main/index.html"), INTEGRO)).toBeNull();
    expect(mainLockedResponse(from("/main/index.html"), FOUNDER)).toBeNull();
    expect(mainLockedResponse(from("/beta/index.html"), STUDENT)).toBeNull();
  });
});
