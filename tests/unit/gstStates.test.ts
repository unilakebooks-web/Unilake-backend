// The GST state table and the name lookup.
import { describe, it, expect } from "vitest";
import {
  GST_STATES,
  gstStateByCode,
  gstStateByName,
  gstStateCodeFromName,
  normaliseStateText,
  SHIPROCKET_STATE_MAX_LENGTH,
  stateForShiprocket,
} from "../../src/config/gstStates.js";

describe("GST_STATES", () => {
  it("has the 36 codes: 01 to 24, 26, 27 and 29 to 38", () => {
    expect(GST_STATES).toHaveLength(36);
    const codes = GST_STATES.map((s) => s.code);
    const expected = [
      ...Array.from({ length: 24 }, (_, i) => String(i + 1).padStart(2, "0")),
      "26",
      "27",
      ...Array.from({ length: 10 }, (_, i) => String(i + 29)),
    ];
    expect(codes).toEqual(expected);
    expect(new Set(codes).size).toBe(36);
    expect(new Set(GST_STATES.map((s) => s.name)).size).toBe(36);
  });

  it("matches the official codes for the key states", () => {
    const code = (name: string) =>
      GST_STATES.find((s) => s.name === name)?.code;
    expect(code("Jammu and Kashmir")).toBe("01");
    expect(code("Delhi")).toBe("07");
    expect(code("Uttar Pradesh")).toBe("09");
    expect(code("Maharashtra")).toBe("27");
    expect(code("Karnataka")).toBe("29");
    expect(code("Telangana")).toBe("36");
    expect(code("Andhra Pradesh")).toBe("37");
    expect(code("Ladakh")).toBe("38");
    expect(code("Dadra and Nagar Haveli and Daman and Diu")).toBe("26");
  });

  it("does not offer 25 (merged into 26), 28 (old Andhra Pradesh), 96, 97 or 99", () => {
    for (const code of ["25", "28", "96", "97", "99", "00", "39"]) {
      expect(gstStateByCode(code)).toBeNull();
    }
  });
});

describe("gstStateByName", () => {
  it("finds every official name exactly", () => {
    for (const s of GST_STATES) expect(gstStateByName(s.name)).toEqual(s);
  });

  it("ignores case, punctuation and extra spaces", () => {
    expect(gstStateCodeFromName("UTTAR PRADESH")).toBe("09");
    expect(gstStateCodeFromName("  uttar   pradesh. ")).toBe("09");
    expect(gstStateCodeFromName("Uttar-Pradesh")).toBe("09");
    expect(gstStateCodeFromName("tamil nadu")).toBe("33");
  });

  it("reads and and & as the same", () => {
    expect(gstStateCodeFromName("Jammu & Kashmir")).toBe("01");
    expect(gstStateCodeFromName("jammu and kashmir")).toBe("01");
    expect(gstStateCodeFromName("Andaman & Nicobar Islands")).toBe("35");
    expect(gstStateCodeFromName("Andaman and Nicobar")).toBe("35");
    expect(gstStateCodeFromName("Dadra & Nagar Haveli and Daman & Diu")).toBe(
      "26"
    );
  });

  it("knows common other names", () => {
    expect(gstStateCodeFromName("Orissa")).toBe("21");
    expect(gstStateCodeFromName("Pondicherry")).toBe("34");
    expect(gstStateCodeFromName("Uttaranchal")).toBe("05");
    expect(gstStateCodeFromName("Chattisgarh")).toBe("22");
    expect(gstStateCodeFromName("New Delhi")).toBe("07");
    expect(gstStateCodeFromName("NCT of Delhi")).toBe("07");
    expect(gstStateCodeFromName("Daman and Diu")).toBe("26");
    expect(gstStateCodeFromName("Dadra and Nagar Haveli")).toBe("26");
    expect(gstStateCodeFromName("Telengana")).toBe("36");
    expect(gstStateCodeFromName("Lakshadweep Islands")).toBe("31");
    expect(gstStateCodeFromName("UP")).toBe("09");
    expect(gstStateCodeFromName("MH")).toBe("27");
  });

  it("ignores accents", () => {
    expect(gstStateCodeFromName("Odisha\u0301")).toBe("21");
  });

  it("never guesses: unknown, partial, empty or ambiguous text is null", () => {
    for (const v of [
      "",
      "   ",
      null,
      undefined,
      "Atlantis",
      "Uttar",
      "Pradesh",
      "Andhra",
      "Jammu",
      "India",
      "Uttar Pradesh Lucknow",
      "09",
      "United Kingdom",
      "California",
    ]) {
      expect(gstStateByName(v)).toBeNull();
      expect(gstStateCodeFromName(v)).toBeNull();
    }
  });
});

describe("normaliseStateText", () => {
  it("lower cases and tidies", () => {
    expect(normaliseStateText("  Jammu & Kashmir. ")).toBe("jammu and kashmir");
  });
});

describe("stateForShiprocket", () => {
  it("gives the 34 character spelling of state 26 a short spelling that still reads as 26", () => {
    const long = "Dadra & Nagar Haveli & Daman & Diu";
    expect(long.length).toBe(34);
    const short = stateForShiprocket(long);
    expect(short.length).toBeLessThanOrEqual(SHIPROCKET_STATE_MAX_LENGTH);
    expect(gstStateCodeFromName(short)).toBe("26");
    expect(stateForShiprocket("Dadra and Nagar Haveli and Daman and Diu")).toBe(
      short
    );
  });

  it("leaves every other text as it is, long or short", () => {
    for (const text of [
      "Maharashtra",
      "Dadra and Nagar Haveli",
      "Atlantis",
      "a".repeat(40),
      "",
    ]) {
      expect(stateForShiprocket(text)).toBe(text);
    }
  });

  it("passes a missing state through, for an order that is not complete yet", () => {
    expect(stateForShiprocket(undefined as unknown as string)).toBeUndefined();
    expect(stateForShiprocket(null as unknown as string)).toBeNull();
  });

  it("every state the picker can write fits Shiprocket once shortened", () => {
    for (const state of GST_STATES) {
      expect(
        stateForShiprocket(state.name).length
      ).toBeLessThanOrEqual(SHIPROCKET_STATE_MAX_LENGTH);
    }
  });
});
