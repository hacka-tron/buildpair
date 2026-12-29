import { describe, expect, it } from "vitest";
import { quietUntil } from "../src";

const NY = "America/New_York";
const at = Date.parse;
const end = (now: string | number, from: string, until: string, zone = NY) => {
  const ms = quietUntil(typeof now === "string" ? at(now) : now, from, until, zone);
  return ms === null ? null : new Date(ms).toISOString();
};

describe("quiet hours", () => {
  it("run over midnight, from exactly the start until exactly the end", () => {
    // New York in January is UTC-5: 22:00 is 03:00Z, 7:00 is 12:00Z.
    expect(end("2027-01-05T02:59:59.999Z", "22:00", "07:00")).toBeNull();
    expect(end("2027-01-05T03:00:00.000Z", "22:00", "07:00")).toBe("2027-01-05T12:00:00.000Z");
    expect(end("2027-01-05T05:00:00.000Z", "22:00", "07:00")).toBe("2027-01-05T12:00:00.000Z");
    expect(end("2027-01-05T11:59:59.999Z", "22:00", "07:00")).toBe("2027-01-05T12:00:00.000Z");
    expect(end("2027-01-05T12:00:00.000Z", "22:00", "07:00")).toBeNull();
  });

  it("run within one day too", () => {
    expect(end("2027-01-05T17:59:59.999Z", "13:00", "14:30")).toBeNull();
    expect(end("2027-01-05T18:00:00.000Z", "13:00", "14:30")).toBe("2027-01-05T19:30:00.000Z");
    expect(end("2027-01-05T19:30:00.000Z", "13:00", "14:30")).toBeNull();
    expect(end("2027-01-05T05:00:00.000Z", "00:00", "06:00")).toBe("2027-01-05T11:00:00.000Z");
    expect(end("2027-01-05T04:59:59.999Z", "18:00", "00:00")).toBe("2027-01-05T05:00:00.000Z");
  });

  it("are read on the person's own clock", () => {
    const now = "2027-01-05T14:00:00Z"; // 23:00 in Tokyo, 9:00 in New York
    expect(end(now, "22:00", "07:00", "Asia/Tokyo")).toBe("2027-01-05T22:00:00.000Z");
    expect(end(now, "22:00", "07:00")).toBeNull();
    expect(end(now, "19:00", "20:00", "Asia/Kathmandu")).toBe("2027-01-05T14:15:00.000Z");
  });

  it("the same time twice is never quiet", () => {
    expect(end("2027-01-05T12:00:00Z", "07:00", "07:00")).toBeNull();
  });

  it("are an hour shorter the night the clocks go forward", () => {
    // 14 March 2027: 2:00 becomes 3:00 at 07:00Z. 22:00 the evening before is still UTC-5, 7:00 is UTC-4.
    expect(end("2027-03-14T03:00:00Z", "22:00", "07:00")).toBe("2027-03-14T11:00:00.000Z");
    expect(end("2027-03-14T11:00:00Z", "22:00", "07:00")).toBeNull();
  });

  it("are an hour longer the night they go back", () => {
    // 7 November 2027: 2:00 becomes 1:00 at 06:00Z.
    expect(end("2027-11-07T02:00:00Z", "22:00", "07:00")).toBe("2027-11-07T12:00:00.000Z");
    expect(end("2027-11-07T11:59:59.999Z", "22:00", "07:00")).toBe("2027-11-07T12:00:00.000Z");
  });

  it("start or end at the change itself when the clocks skip that time", () => {
    expect(end("2027-03-14T06:59:59.999Z", "22:00", "02:30")).toBe("2027-03-14T07:00:00.000Z");
    expect(end("2027-03-14T07:00:00.000Z", "22:00", "02:30")).toBeNull();
    expect(end("2027-03-14T06:59:59.999Z", "02:30", "03:10")).toBeNull();
    expect(end("2027-03-14T07:00:00.000Z", "02:30", "03:10")).toBe("2027-03-14T07:10:00.000Z");
    // Both are skipped, so there is nothing of them that day.
    expect(end("2027-03-14T07:00:00.000Z", "02:15", "02:45")).toBeNull();
  });

  it("take the first of a time that comes twice, and don't start or end again at the second", () => {
    // 1:30 is at 05:30Z and again at 06:30Z.
    expect(end("2027-11-07T05:29:59.999Z", "22:00", "01:30")).toBe("2027-11-07T05:30:00.000Z");
    for (const later of ["05:30:00", "06:00:00", "06:29:59", "06:30:00"])
      expect(end(`2027-11-07T${later}Z`, "22:00", "01:30")).toBeNull();
    expect(end("2027-11-07T05:30:00Z", "01:30", "07:00")).toBe("2027-11-07T12:00:00.000Z");
    // The clock shows 1:00 again half an hour in, and it is still quiet.
    expect(end("2027-11-07T06:00:00Z", "01:30", "07:00")).toBe("2027-11-07T12:00:00.000Z");
  });

  it("work where the change is at midnight or half an hour, and south of the equator", () => {
    // Cairo, 30 April 2027: midnight becomes 1:00 at 22:00Z the day before.
    expect(end("2027-04-29T22:00:00Z", "00:00", "06:00", "Africa/Cairo")).toBe("2027-04-30T03:00:00.000Z");
    expect(end("2027-04-29T21:59:59.999Z", "00:00", "06:00", "Africa/Cairo")).toBeNull();
    // Lord Howe, 3 October 2027: 2:00 becomes 2:30 at 15:30Z the day before.
    expect(end("2027-10-02T15:00:00Z", "22:00", "02:15", "Australia/Lord_Howe")).toBe(
      "2027-10-02T15:30:00.000Z",
    );
    expect(end("2027-04-03T13:00:00Z", "22:00", "07:00", "Australia/Sydney")).toBe(
      "2027-04-03T21:00:00.000Z",
    );
  });

  it("one stretch a day around every clock change, wherever it is asked from", () => {
    // Ten days around each change of 2027. A whole year of questions took longer than a test may on a slow machine.
    for (const [zone, start] of [
      [NY, "2027-03-09"],
      [NY, "2027-11-02"],
      ["Australia/Lord_Howe", "2027-03-30"],
      ["Australia/Lord_Howe", "2027-09-28"],
    ] as const) {
      let stretches = 0;
      let last: number | null = null;
      const first = at(`${start}T00:00:00Z`);
      // Every two hours. The end never moves while it is quiet, and is quiet's own end.
      for (let t = first; t < first + 10 * 86_400_000; t += 7_200_000) {
        const until = quietUntil(t, "22:00", "07:00", zone);
        if (until !== null && until !== last) {
          stretches++;
          expect(until).toBeGreaterThan(t);
          expect(until - t).toBeLessThanOrEqual(10 * 3_600_000);
        }
        if (until === null && last !== null) expect(t).toBeGreaterThanOrEqual(last);
        last = until ?? last;
      }
      expect(stretches).toBeGreaterThanOrEqual(10);
      expect(stretches).toBeLessThanOrEqual(11);
    }
  });
});
