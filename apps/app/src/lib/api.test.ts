import { beforeEach, expect, it, vi } from "vitest";

vi.mock("./config", () => ({ API_URL: "http://api.test" }));
vi.mock("./auth", () => ({ authHeaders: async () => ({}) }));

const urls: string[] = [];
let status = 200;
let reply: unknown = {};
vi.stubGlobal("fetch", async (url: string) => {
  urls.push(url);
  return { ok: status < 400, status, json: async () => reply };
});

const { api, asQuery, drawnFor, listSpaces } = await import("./api");

beforeEach(() => {
  urls.length = 0;
  status = 200;
  reply = {};
  drawnFor(undefined);
});

it("names the person it was given, even when the ID is empty", async () => {
  await api("/spaces", { as: "maya" });
  await api("/spaces?x=1", { as: "" });
  expect(urls).toEqual(["http://api.test/spaces?as=maya", "http://api.test/spaces?x=1&as="]);
});

it("names the person the screen was drawn for when the call doesn't say", async () => {
  drawnFor("maya");
  await listSpaces();
  drawnFor("");
  await api("/discover?q=a");
  expect(urls).toEqual(["http://api.test/spaces?as=maya", "http://api.test/discover?q=a&as="]);
});

it("names nobody before the first screen is drawn, and an explicit person wins", async () => {
  await api("/spaces");
  drawnFor("maya");
  await api("/spaces", { as: "jordan" });
  expect(urls).toEqual(["http://api.test/spaces", "http://api.test/spaces?as=jordan"]);
});

it("says what happened and what to do when someone else is signed in now", async () => {
  status = 401;
  reply = {
    code: "other_person",
    error: "Someone else is signed in here now. Copy anything you typed, then reload or reopen Buildpair.",
  };
  drawnFor("maya");
  await expect(api("/me/blocks")).rejects.toMatchObject({
    status: 401,
    code: "other_person",
    message: "Someone else is signed in here now. Copy anything you typed, then reload or reopen Buildpair.",
  });
});

it("hands the same person to requests that don't go through api()", () => {
  expect(asQuery()).toBeUndefined();
  drawnFor("maya");
  expect(asQuery()).toEqual({ query: { as: "maya" } });
  drawnFor("");
  expect(asQuery()).toEqual({ query: { as: "" } });
});
