// Shiprocket sends India local time with no zone marker. These times drive the delivery time shown to the
// customer and the timing of the review emails, so a UTC reading would put them 5.5 hours late.
import { describe, it, expect } from "vitest";
import {
  parseShiprocketDate,
  parseShiprocketWebhookTimestamp,
} from "../../src/utils/shiprocketTime.js";

describe("parseShiprocketDate", () => {
  it("reads yyyy-MM-dd HH:mm:ss as India time", () => {
    expect(parseShiprocketDate("2026-12-11 10:00:00")).toEqual(
      new Date("2026-12-11T04:30:00Z")
    );
  });

  it("drops a fractional part", () => {
    expect(parseShiprocketDate("2026-12-11 10:00:00.000000")).toEqual(
      new Date("2026-12-11T04:30:00Z")
    );
  });

  it("reads a date alone as midnight in India, which keeps the same India day", () => {
    expect(parseShiprocketDate("2026-12-11")).toEqual(
      new Date("2026-12-10T18:30:00Z")
    );
  });

  it("crosses midnight correctly for an early morning India time", () => {
    expect(parseShiprocketDate("2026-12-11 02:15:00")).toEqual(
      new Date("2026-12-10T20:45:00Z")
    );
  });

  it.each([undefined, null, "", "not a date", "2026-12-11 10:00:00Z"])(
    "returns null for %s",
    (s) => {
      expect(parseShiprocketDate(s)).toBeNull();
    }
  );
});

describe("parseShiprocketWebhookTimestamp", () => {
  it("reads dd mm yyyy HH:mm:ss as India time", () => {
    expect(parseShiprocketWebhookTimestamp("05 11 2026 14:32:10")).toEqual(
      new Date("2026-11-05T09:02:10Z")
    );
  });

  it("reads yyyy-mm-dd HH:mm:ss as India time, ignoring surrounding spaces", () => {
    expect(parseShiprocketWebhookTimestamp(" 2021-07-02 16:41:59 ")).toEqual(
      new Date("2021-07-02T11:11:59Z")
    );
  });

  it.each([undefined, null, 42, "", "   ", "5 11 2026 14:32:10", "2026/11/05 14:32:10"])(
    "returns null for %s",
    (s) => {
      expect(parseShiprocketWebhookTimestamp(s)).toBeNull();
    }
  );
});
