// The financial year and the India calendar day of a billing document are judged in IST, never in the
// server's time zone.
import { describe, it, expect } from "vitest";
import {
  endOfIstDay,
  financialYearOf,
  fyLabel,
  istDateOf,
  istDateString,
} from "../../src/services/billing/fyLabel.js";

describe("financialYearOf", () => {
  it("starts on 1 April and ends on 31 March", () => {
    expect(financialYearOf(new Date("2027-03-31T12:00:00+05:30"))).toBe(2026);
    expect(financialYearOf(new Date("2027-04-01T12:00:00+05:30"))).toBe(2027);
    expect(financialYearOf(new Date("2026-12-25T09:00:00+05:30"))).toBe(2026);
    expect(financialYearOf(new Date("2026-04-01T00:00:00+05:30"))).toBe(2026);
    expect(financialYearOf(new Date("2026-03-31T23:59:59.999+05:30"))).toBe(
      2025
    );
  });

  it("moves to the new year at 00:15 IST on 1 April while UTC is still 31 March", () => {
    const at = new Date("2027-04-01T00:15:00+05:30");
    expect(at.toISOString()).toBe("2027-03-31T18:45:00.000Z");
    expect(financialYearOf(at)).toBe(2027);
    expect(fyLabel(financialYearOf(at))).toBe("27-28");
  });

  it("stays in the old year at 23:45 IST on 31 March, though UTC is already past 18:00", () => {
    const at = new Date("2027-03-31T23:45:00+05:30");
    expect(financialYearOf(at)).toBe(2026);
    expect(fyLabel(2026)).toBe("26-27");
  });

  it("does not depend on the process time zone", () => {
    const before = process.env.TZ;
    try {
      for (const tz of ["UTC", "America/Los_Angeles", "Pacific/Auckland"]) {
        process.env.TZ = tz;
        expect(financialYearOf(new Date("2027-03-31T19:00:00Z"))).toBe(2027);
        expect(financialYearOf(new Date("2027-03-31T17:00:00Z"))).toBe(2026);
      }
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it("refuses an invalid date", () => {
    expect(() => financialYearOf(new Date("nope"))).toThrow(RangeError);
  });
});

describe("fyLabel", () => {
  it("prints two digits of each year", () => {
    expect(fyLabel(2026)).toBe("26-27");
    expect(fyLabel(2027)).toBe("27-28");
    expect(fyLabel(2099)).toBe("99-00");
    expect(fyLabel(2005)).toBe("05-06");
  });
});

describe("India dates", () => {
  it("istDateString and istDateOf give the IST calendar day", () => {
    const at = new Date("2027-03-31T19:30:00Z"); // 01:00 on 1 April in India
    expect(istDateString(at)).toBe("2027-04-01");
    expect(istDateOf(at).toISOString()).toBe("2027-04-01T00:00:00.000Z");
  });

  it("endOfIstDay is 23:59:59.999 IST of the same India day", () => {
    const end = endOfIstDay(new Date("2027-01-24T05:00:00Z"));
    expect(end.toISOString()).toBe("2027-01-24T18:29:59.999Z");
    expect(istDateString(end)).toBe("2027-01-24");
    expect(istDateString(new Date(end.getTime() + 1))).toBe("2027-01-25");
  });

  it("endOfIstDay of an expiry just after UTC midnight is still the India day of that moment", () => {
    // 00:10 IST on 25 Jan is 18:40 UTC on 24 Jan.
    expect(endOfIstDay(new Date("2027-01-24T18:40:00Z")).toISOString()).toBe(
      "2027-01-25T18:29:59.999Z"
    );
  });
});
