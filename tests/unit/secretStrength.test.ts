import { describe, it, expect } from "vitest";
import {
  MIN_SECRET_LENGTH,
  shortSecrets,
} from "../../src/config/secretStrength.js";

describe("shortSecrets", () => {
  it("uses a minimum of 32 characters", () => {
    expect(MIN_SECRET_LENGTH).toBe(32);
  });

  it("reports only the name and length of each secret below the minimum", () => {
    const value = "short-secret-value";
    const result = shortSecrets({
      RAZORPAY_WEBHOOK_SECRET: value,
      SHIPROCKET_WEBHOOK_TOKEN: "x".repeat(31),
      BETTER_AUTH_SECRET: "y".repeat(40),
    });
    expect(result).toEqual([
      { name: "RAZORPAY_WEBHOOK_SECRET", length: value.length },
      { name: "SHIPROCKET_WEBHOOK_TOKEN", length: 31 },
    ]);
    // The value must never be part of what gets logged.
    expect(JSON.stringify(result)).not.toContain(value);
  });

  it("accepts a secret of exactly the minimum length", () => {
    expect(shortSecrets({ A: "a".repeat(32) })).toEqual([]);
  });

  it("does not report a missing or empty secret (the required-variable check handles those)", () => {
    expect(shortSecrets({ A: undefined, B: "" })).toEqual([]);
  });

  it("measures the length as stored, without trimming", () => {
    // The value is used exactly as configured (spaces included), so padding counts toward its length.
    expect(shortSecrets({ A: " ".repeat(2) + "a".repeat(30) })).toEqual([]);
    expect(shortSecrets({ A: "a".repeat(30) + "  " })).toEqual([]);
    expect(shortSecrets({ A: " ".repeat(40) })).toEqual([]);
  });

  it("does not report an empty string among other values", () => {
    expect(shortSecrets({ A: "", B: "short" })).toEqual([
      { name: "B", length: 5 },
    ]);
  });

  it("honours a custom minimum", () => {
    expect(shortSecrets({ A: "abcd" }, 5)).toEqual([{ name: "A", length: 4 }]);
    expect(shortSecrets({ A: "abcde" }, 5)).toEqual([]);
  });
});
