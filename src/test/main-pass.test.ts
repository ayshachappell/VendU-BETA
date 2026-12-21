import { beforeAll, describe, expect, it } from "vitest";
import { mainPassCookie, mainPassEmail } from "@/lib/main-pass.server";

const page = (cookie?: string) =>
  new Request("http://site.test/main/index.html", cookie ? { headers: { cookie } } : {});
const pair = (line: string | null) => (line ?? "").split(";")[0] ?? "";

describe("the Main page pass", () => {
  beforeAll(() => {
    process.env["INTERNAL_LOGIN_SECRET"] = "test-secret-for-main-pass";
  });

  it("is issued only to the two owner/admin addresses", async () => {
    expect(await mainPassCookie("ayshac@venduapp.com")).toBeTruthy();
    expect(await mainPassCookie("ayshac@integroservicegroup.com")).toBeTruthy();
    for (const email of [
      "student@fvsu.edu",
      "test@venduapp.com",
      "tests@venduapp.com",
      "info@integroservicegroup.com",
      null,
    ])
      expect(await mainPassCookie(email)).toBeNull();
  });

  it("opens Main for the owner and for nobody without it", async () => {
    const good = pair(await mainPassCookie("ayshac@venduapp.com"));
    expect(await mainPassEmail(page(good))).toBe("ayshac@venduapp.com");
    expect(await mainPassEmail(page())).toBeNull();
    expect(await mainPassEmail(page("vendu_main_pass=made.up"))).toBeNull();
  });

  it("refuses a pass that was altered to name someone else", async () => {
    const good = pair(await mainPassCookie("ayshac@venduapp.com"));
    const [, sig] = good.split("=")[1]!.split(".");
    const forged = Buffer.from(
      JSON.stringify({ email: "student@fvsu.edu", exp: Date.now() + 60000 }),
    ).toString("base64url");
    expect(await mainPassEmail(page(`vendu_main_pass=${forged}.${sig}`))).toBeNull();
  });
});
