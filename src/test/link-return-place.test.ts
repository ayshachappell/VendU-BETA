import { describe, expect, it } from "vitest";
import { waitingRequest } from "@/lib/edu-verification.server";
import { signsInHere, ticketEmail } from "@/lib/vendu-magic-link";

const t = 1_800_000_000_000;
const ticket = (email: string) => `${btoa(JSON.stringify({ email })).replace(/=+$/, "")}.sig`;

describe("sign-in happens where it was asked for", () => {
  it("signs in the browser that asked for the link", () => {
    expect(
      signsInHere({
        linkEmail: "Sam@School.edu",
        ticketEmail: ticketEmail(ticket("sam@school.edu")),
        waiting: "web",
      }),
    ).toBe(true);
  });
  it("does not sign in a browser when the phone app asked", () => {
    expect(signsInHere({ linkEmail: "sam@school.edu", ticketEmail: null, waiting: "app" })).toBe(
      false,
    );
  });
  it("does not sign in a second browser when another browser asked", () => {
    expect(signsInHere({ linkEmail: "sam@school.edu", ticketEmail: null, waiting: "web" })).toBe(
      false,
    );
  });
  it("ignores a ticket held for a different address", () => {
    expect(
      signsInHere({
        linkEmail: "sam@school.edu",
        ticketEmail: ticketEmail(ticket("alex@school.edu")),
        waiting: "home",
      }),
    ).toBe(false);
  });
  it("signs in here when nothing is waiting (school-email change)", () => {
    expect(signsInHere({ linkEmail: "sam@school.edu", ticketEmail: null, waiting: null })).toBe(
      true,
    );
  });
});

describe("which place is waiting for a link", () => {
  it("reports where the newest request came from", () => {
    expect(
      waitingRequest(
        [
          { kind: "link-sent", at: t },
          { kind: "link-from:app", at: t + 40 },
        ],
        t + 60_000,
      ),
    ).toBe("app");
  });
  it("uses the newest request when there were several", () => {
    expect(
      waitingRequest(
        [
          { kind: "link-sent", at: t },
          { kind: "link-from:app", at: t + 40 },
          { kind: "link-sent", at: t + 90_000 },
          { kind: "link-from:home", at: t + 90_040 },
        ],
        t + 120_000,
      ),
    ).toBe("home");
  });
  it("reports nothing once that request was signed in", () => {
    expect(
      waitingRequest(
        [
          { kind: "link-sent", at: t },
          { kind: "link-from:web", at: t + 40 },
          { kind: "handoff:abc", at: t + 30_000 },
        ],
        t + 60_000,
      ),
    ).toBeNull();
  });
  it("reports nothing after the 15 minute wait", () => {
    expect(waitingRequest([{ kind: "link-sent", at: t }], t + 16 * 60_000)).toBeNull();
  });
  it("reports nothing when no link was asked for", () => {
    expect(waitingRequest([{ kind: "send", at: t }], t + 1000)).toBeNull();
  });
});
