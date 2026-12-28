import { describe, expect, it } from "vitest";
import { mayHandOffSession } from "@/lib/edu-verification.server";

const t = 1_800_000_000_000;

describe("signing in the device that asked for the emailed link", () => {
  it("unlocks once the link is pressed after the request", () => {
    expect(
      mayHandOffSession({
        requestedAt: t,
        pressedAt: t + 30_000,
        latestRequestAt: t,
        alreadyUsed: false,
      }),
    ).toBe(true);
  });
  it("stays locked while the link has not been pressed", () => {
    expect(
      mayHandOffSession({
        requestedAt: t,
        pressedAt: null,
        latestRequestAt: t,
        alreadyUsed: false,
      }),
    ).toBe(false);
  });
  it("ignores a link pressed before this device asked", () => {
    expect(
      mayHandOffSession({
        requestedAt: t,
        pressedAt: t - 60_000,
        latestRequestAt: t,
        alreadyUsed: false,
      }),
    ).toBe(false);
  });
  it("only the most recent request for an address can unlock", () => {
    expect(
      mayHandOffSession({
        requestedAt: t,
        pressedAt: t + 90_000,
        latestRequestAt: t + 60_000,
        alreadyUsed: false,
      }),
    ).toBe(false);
  });
  it("works once per request", () => {
    expect(
      mayHandOffSession({
        requestedAt: t,
        pressedAt: t + 30_000,
        latestRequestAt: t,
        alreadyUsed: true,
      }),
    ).toBe(false);
  });
});
