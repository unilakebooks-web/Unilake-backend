import { describe, expect, it } from "vitest";
import { positiveIntegerOr } from "../../src/config/usageLimits.js";

describe("optional whole-number settings", () => {
  it("uses a valid value", () => {
    expect(positiveIntegerOr("250", 600)).toBe(250);
  });

  it("falls back to the default for a missing, zero, negative, fractional or invalid value", () => {
    for (const value of [undefined, "", "0", "-5", "2.5", "many", "NaN"]) {
      expect(positiveIntegerOr(value, 600)).toBe(600);
    }
  });
});
