import { SELF } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import { describe, expect, it } from "vitest";
import { signIn } from "./helpers";

describe("profile", () => {
  it("saves what you're building and your time zone", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const res = await maya.post("/api/auth/update-user", {
      name: "Maya Chen",
      building: "Ledgerly, invoicing for freelancers",
      timeZone: "America/Chicago",
    });
    expect(res.status).toBe(200);
    const session = (await (await maya.get("/api/auth/get-session")).json()) as {
      user: { name: string; building: string; timeZone: string };
    };
    expect(session.user).toMatchObject({
      name: "Maya Chen",
      building: "Ledgerly, invoicing for freelancers",
      timeZone: "America/Chicago",
    });
  });

  it("refuses a profile change that names someone else, with words the person can act on", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const mayaId = ((await (await maya.get("/me")).json()) as { id: string }).id;
    const res = await jordan.post(`/api/auth/update-user?as=${mayaId}`, { name: "Not Jordan" });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { code: string; message: string; error: string };
    expect(body.code).toBe("other_person");
    expect(body.message).toBe(body.error);
    expect(body.message).toContain("Someone else is signed in");
    const session = (await (await jordan.get("/api/auth/get-session")).json()) as { user: { name: string } };
    expect(session.user.name).not.toBe("Not Jordan");
    // The right name, no name (earlier app versions) and an empty name that matches nobody.
    expect((await maya.post(`/api/auth/update-user?as=${mayaId}`, { building: "A" })).status).toBe(200);
    expect((await maya.post("/api/auth/update-user", { building: "B" })).status).toBe(200);
    expect((await maya.post("/api/auth/update-user?as=", { building: "C" })).status).toBe(401);
  });

  it.each<[Record<string, unknown>, string]>([
    [{ name: "x".repeat(81) }, "name"],
    [{ building: "x".repeat(141) }, "building"],
    [{ building: 42 }, "building"],
    [{ timeZone: "Mars/Olympus" }, "time zone"],
    [{ timeZone: "x".repeat(100) }, "time zone"],
    [{ timeZone: "+05:30" }, "time zone"],
    [{ timeZone: "utc" }, "time zone"],
    [{ name: { a: 1 } }, "name"],
    [{ image: "x".repeat(501) }, "image"],
  ])("refuses %j (%s)", async (body) => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const res = await maya.post("/api/auth/update-user", body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "INVALID_PROFILE" });
  });

  it("refuses a form-encoded sign-up, so the size checks can't be skipped", async () => {
    const res = await SELF.fetch("http://localhost:8787/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://localhost:8081" },
      body: new URLSearchParams({
        name: "x".repeat(900),
        email: `form-${newId()}@example.com`,
        password: "correct horse battery",
        timeZone: "Mars/X",
      }).toString(),
    });
    expect(res.status).toBe(415);
  });

  it("accepts UTC", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    expect((await maya.post("/api/auth/update-user", { timeZone: "UTC" })).status).toBe(200);
  });

  it("lets you clear what you're building", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    await maya.post("/api/auth/update-user", { building: "Something" });
    expect((await maya.post("/api/auth/update-user", { building: null })).status).toBe(200);
  });
});
