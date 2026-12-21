import { describe, expect, it } from "vitest";
import { isTimeZone, nextRepeat, reminderAt, zonedTime } from "../src";

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16);

describe("when a reminder is due", () => {
  it("counts back from the item's time, on the person's own clock", () => {
    const at = (c: Parameters<typeof reminderAt>[2]) =>
      iso(reminderAt("2026-12-22", "15:00", c, "America/New_York"));
    expect(at("at")).toBe("2026-12-22T20:00");
    expect(at("5m")).toBe("2026-12-22T19:55");
    expect(at("30m")).toBe("2026-12-22T19:30");
    expect(at("1h")).toBe("2026-12-22T19:00");
    expect(at("1d")).toBe("2026-12-21T20:00");
  });

  it("uses 9:00 that day or the day before when there is no time", () => {
    const at = (c: Parameters<typeof reminderAt>[2]) =>
      iso(reminderAt("2027-01-01", null, c, "Europe/Berlin"));
    expect(at("at")).toBe("2027-01-01T08:00");
    expect(at("1d")).toBe("2026-12-31T08:00");
    // Left over from when the item had a time.
    expect(at("30m")).toBe("2027-01-01T08:00");
  });

  it("works in zones ahead of and behind UTC, over midnight, and with odd offsets", () => {
    expect(iso(zonedTime("2026-12-22", "00:00", "Asia/Tokyo"))).toBe("2026-12-21T15:00");
    expect(iso(zonedTime("2026-12-22", "09:00", "Pacific/Kiritimati"))).toBe("2026-12-21T19:00");
    expect(iso(zonedTime("2026-12-22", "23:30", "Pacific/Pago_Pago"))).toBe("2026-12-23T10:30");
    expect(iso(zonedTime("2026-12-22", "09:00", "Asia/Kathmandu"))).toBe("2026-12-22T03:15");
    expect(iso(zonedTime("2026-12-22", "09:00", "UTC"))).toBe("2026-12-22T09:00");
    expect(iso(reminderAt("2026-12-22", "00:10", "30m", "America/Los_Angeles"))).toBe("2026-12-22T07:40");
  });

  it("puts a time the clocks skip just after the change", () => {
    // New York, 14 March 2027: 2:00 becomes 3:00. 2:30 is taken as 3:30 (UTC-4).
    expect(iso(zonedTime("2027-03-14", "02:30", "America/New_York"))).toBe("2027-03-14T07:30");
    expect(iso(zonedTime("2027-03-14", "01:59", "America/New_York"))).toBe("2027-03-14T06:59");
    expect(iso(zonedTime("2027-03-14", "03:00", "America/New_York"))).toBe("2027-03-14T07:00");
    expect(iso(zonedTime("2027-03-28", "02:30", "Europe/Berlin"))).toBe("2027-03-28T01:30");
  });

  it("takes the first of a time that comes twice", () => {
    // New York, 7 November 2027: 1:30 comes at UTC-4 and again at UTC-5.
    expect(iso(zonedTime("2027-11-07", "01:30", "America/New_York"))).toBe("2027-11-07T05:30");
    expect(iso(zonedTime("2027-11-07", "02:00", "America/New_York"))).toBe("2027-11-07T07:00");
    expect(iso(zonedTime("2027-10-31", "02:30", "Europe/Berlin"))).toBe("2027-10-31T00:30");
    // South of the equator the changes are the other way round.
    expect(iso(zonedTime("2027-04-04", "02:30", "Australia/Sydney"))).toBe("2027-04-03T15:30");
    expect(iso(zonedTime("2027-10-03", "02:30", "Australia/Sydney"))).toBe("2027-10-02T16:30");
  });

  it("keeps 9:00 at 9:00 on both sides of a clock change, also a day before and when it repeats", () => {
    const zone = "America/New_York";
    expect(iso(reminderAt("2027-03-14", null, "1d", zone))).toBe("2027-03-13T14:00");
    expect(iso(reminderAt("2027-03-14", null, "at", zone))).toBe("2027-03-14T13:00");
    let day = "2027-11-06";
    const times: string[] = [];
    for (let i = 0; i < 3; i++) {
      times.push(iso(reminderAt(day, "09:00", "at", zone)));
      day = nextRepeat({ kind: "days", every: 1 }, day, day);
    }
    expect(times).toEqual(["2027-11-06T13:00", "2027-11-07T14:00", "2027-11-08T14:00"]);
  });

  it("knows a time zone from a made-up one", () => {
    expect(isTimeZone("Europe/Berlin")).toBe(true);
    expect(isTimeZone("Mars/Base")).toBe(false);
    expect(isTimeZone("")).toBe(false);
  });
});
