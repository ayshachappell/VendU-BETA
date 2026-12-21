import { describe, expect, it } from "vitest";
import {
  isDemoOnlyEmail,
  isFounderEmail,
  isInternalEmail,
  isStaffEmail,
  mayUseMain,
  normalizeAccessEmail,
} from "@/lib/edu-verification.server";

const OWNERS = ["ayshac@venduapp.com", "ayshac@integroservicegroup.com"];
const TESTERS = ["test@venduapp.com", "tests@venduapp.com"];
const REMOVED = [
  "info@integroservicegroup.com",
  "help@integroservicegroup.com",
  "test@school.edu",
  "test@spelman.edu",
  "admin@venduapp.com",
];

describe("who may sign in (owner decision 2026-12-21)", () => {
  it("owners: sign-in, Main and admin console", () => {
    for (const e of OWNERS) {
      expect(normalizeAccessEmail(e)).toBe(e);
      expect(mayUseMain(e)).toBe(true);
      expect(isDemoOnlyEmail(e)).toBe(false);
    }
  });

  it("only ayshac@venduapp.com has the Founder posting features", () => {
    expect(isFounderEmail("ayshac@venduapp.com")).toBe(true);
    expect(isFounderEmail("ayshac@integroservicegroup.com")).toBe(false);
  });

  it("admin@venduapp.com (removed 2026-12-21): no sign-in, no Main, no admin console", () => {
    for (const e of ["admin@venduapp.com", " Admin@VendUApp.com "]) {
      expect(normalizeAccessEmail(e)).toBeNull();
      expect(mayUseMain(e)).toBe(false);
      expect(isStaffEmail(e)).toBe(false);
      expect(isInternalEmail(e)).toBe(false);
    }
  });

  it("testers: demo only, no Main, no admin console", () => {
    for (const e of TESTERS) {
      expect(normalizeAccessEmail(e)).toBe(e);
      expect(isDemoOnlyEmail(e)).toBe(true);
      expect(mayUseMain(e)).toBe(false);
      expect(isStaffEmail(e)).toBe(false);
    }
  });

  it("removed addresses cannot sign in at all, .edu ones included", () => {
    for (const e of [...REMOVED, " INFO@IntegroServiceGroup.com "]) {
      expect(normalizeAccessEmail(e)).toBeNull();
      expect(mayUseMain(e)).toBe(false);
      expect(isInternalEmail(e)).toBe(false);
    }
  });

  it("no domain and no settings list grants access", () => {
    process.env["FOUNDER_EMAILS"] = "listed@example.com,info@integroservicegroup.com";
    process.env["FOUNDER_EMAILS_ADDITIONAL"] = "other@integroservicegroup.com";
    process.env["CEO_EMAILS"] = "boss@example.com";
    for (const e of [
      "listed@example.com",
      "boss@example.com",
      "other@integroservicegroup.com",
      "someone@integroservicegroup.com",
      "someone@venduapp.com",
      "support@venduapp.com",
    ]) {
      expect(normalizeAccessEmail(e)).toBeNull();
      expect(mayUseMain(e)).toBe(false);
    }
  });

  it("real students still sign in, to Beta only", () => {
    for (const e of ["student@fvsu.edu", "student@spelman.edu"]) {
      expect(normalizeAccessEmail(e)).toBe(e);
      expect(mayUseMain(e)).toBe(false);
      expect(isDemoOnlyEmail(e)).toBe(false);
    }
  });
});
