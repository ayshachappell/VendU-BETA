import { describe, expect, it } from "vitest";
import { countsAsEmailSend, normalizePassword } from "@/lib/edu-verification.server";

describe("password rule: 8+ characters with a letter, a number and a symbol", () => {
  it("accepts an 8-character password with all three", () => {
    expect(normalizePassword("Abc123!x")).toBe("Abc123!x");
  });
  it("refuses 7 characters", () => {
    expect(normalizePassword("Abc12!x")).toBeNull();
  });
  it("refuses a password with no symbol, no number or no letter", () => {
    expect(normalizePassword("Abcd1234")).toBeNull();
    expect(normalizePassword("Abcdefg!")).toBeNull();
    expect(normalizePassword("1234567!")).toBeNull();
  });
});

describe("sign-in email limit", () => {
  it("counts only emails that were sent", () => {
    expect(countsAsEmailSend("send")).toBe(true);
    expect(countsAsEmailSend("change-email:old@school.edu")).toBe(true);
  });
  it("ignores ordinary app activity", () => {
    for (const kind of ["feed_like", "feed_post", "login", "booking", "event_interest", "check"])
      expect(countsAsEmailSend(kind)).toBe(false);
  });
});
