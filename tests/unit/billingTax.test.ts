// The Tax Invoice maths of the lapsed paid preview fee, in whole paise with half up rounding.
import { describe, it, expect } from "vitest";
import {
  moneyToPaise,
  paiseToMoney,
  splitInclusiveTax,
  taxFieldsForPdf,
} from "../../src/services/billing/taxMath.js";

const UP = "09";
const DELHI = "07";

describe("splitInclusiveTax: the approved reconciliation table", () => {
  it("49.00 in Uttar Pradesh: 41.53, CGST 3.74, SGST 3.74, round off -0.01", () => {
    expect(splitInclusiveTax("49.00", UP)).toEqual({
      taxable: "41.53",
      cgst: "3.74",
      sgst: "3.74",
      igst: "0.00",
      roundOff: "-0.01",
      grandTotal: "49.00",
      intraState: true,
      showRoundOff: true,
    });
  });

  it("49.00 in any other state: 41.53, IGST 7.48, round off -0.01", () => {
    expect(splitInclusiveTax("49.00", DELHI)).toEqual({
      taxable: "41.53",
      cgst: "0.00",
      sgst: "0.00",
      igst: "7.48",
      roundOff: "-0.01",
      grandTotal: "49.00",
      intraState: false,
      showRoundOff: true,
    });
  });

  it("50.00 in Uttar Pradesh: 42.37, CGST 3.81, SGST 3.81, round off +0.01", () => {
    const s = splitInclusiveTax("50.00", UP);
    expect([s.taxable, s.cgst, s.sgst, s.igst, s.roundOff]).toEqual([
      "42.37",
      "3.81",
      "3.81",
      "0.00",
      "0.01",
    ]);
    expect(s.showRoundOff).toBe(true);
  });

  it("50.00 in any other state: 42.37, IGST 7.63, round off 0.00 and hidden", () => {
    const s = splitInclusiveTax("50.00", "29");
    expect([s.taxable, s.cgst, s.sgst, s.igst, s.roundOff]).toEqual([
      "42.37",
      "0.00",
      "0.00",
      "7.63",
      "0.00",
    ]);
    expect(s.showRoundOff).toBe(false);
  });

  it("the sample month's UP invoice: CGST 3.74 + SGST 3.74 = 7.48 of GST payable", () => {
    const s = splitInclusiveTax("49", UP);
    expect(moneyToPaise(s.cgst) + moneyToPaise(s.sgst)).toBe(748);
  });
});

describe("splitInclusiveTax: arithmetic", () => {
  it("always adds back to the total: taxable + taxes + round off = total, for every whole rupee fee", () => {
    for (let rupees = 1; rupees <= 2000; rupees++) {
      for (const state of [UP, DELHI]) {
        const s = splitInclusiveTax(`${rupees}.00`, state);
        const sum =
          moneyToPaise(s.taxable) +
          moneyToPaise(s.cgst) +
          moneyToPaise(s.sgst) +
          moneyToPaise(s.igst) +
          Number(s.roundOff.replace(".", ""));
        expect(sum).toBe(rupees * 100);
        // Round off is never more than a paisa or two for an 18% split.
        expect(
          Math.abs(Number(s.roundOff.replace(".", "")))
        ).toBeLessThanOrEqual(2);
      }
    }
  });

  it("rounds half up, not half even", () => {
    // 59 paise is 0.59: 0.59 / 1.18 = 0.5 exactly, which rounds up to 0.50 only with half up.
    expect(splitInclusiveTax("0.59", DELHI).taxable).toBe("0.50");
    // 1.77 / 1.18 = 1.5 exactly.
    expect(splitInclusiveTax("1.77", DELHI).taxable).toBe("1.50");
  });

  it("handles amounts of a thousand rupees and more", () => {
    const s = splitInclusiveTax("1180.00", UP);
    expect([s.taxable, s.cgst, s.sgst, s.roundOff]).toEqual([
      "1000.00",
      "90.00",
      "90.00",
      "0.00",
    ]);
    expect(s.showRoundOff).toBe(false);
  });

  it("takes an amount without decimals or with one decimal", () => {
    expect(splitInclusiveTax("49", UP).grandTotal).toBe("49.00");
    expect(splitInclusiveTax("49.5", UP).grandTotal).toBe("49.50");
  });

  it("uses a stored rate when one is given", () => {
    const s = splitInclusiveTax("1050.00", DELHI, 500);
    expect([s.taxable, s.igst]).toEqual(["1000.00", "50.00"]);
  });

  it("refuses what it cannot read instead of guessing", () => {
    expect(() => splitInclusiveTax("-49.00", UP)).toThrow(RangeError);
    expect(() => splitInclusiveTax("49.001", UP)).toThrow(RangeError);
    expect(() => splitInclusiveTax("abc", UP)).toThrow(RangeError);
    expect(() => splitInclusiveTax("49.00", "9")).toThrow(RangeError);
    expect(() => splitInclusiveTax("49.00", "UP")).toThrow(RangeError);
    expect(() => splitInclusiveTax("49.00", UP, -1)).toThrow(RangeError);
    expect(() => splitInclusiveTax("49.00", UP, 18.5)).toThrow(RangeError);
  });
});

describe("taxFieldsForPdf: hidden lines are left out", () => {
  it("UP shows CGST and SGST, hides IGST, shows a round off", () => {
    expect(taxFieldsForPdf(splitInclusiveTax("49.00", UP))).toEqual({
      taxableValue: "41.53",
      cgst: "3.74",
      sgst: "3.74",
      igst: undefined,
      roundOff: "-0.01",
    });
  });

  it("another state shows IGST only, and no round off when it is 0.00", () => {
    expect(taxFieldsForPdf(splitInclusiveTax("50.00", DELHI))).toEqual({
      taxableValue: "42.37",
      cgst: undefined,
      sgst: undefined,
      igst: "7.63",
      roundOff: undefined,
    });
  });
});

describe("money helpers", () => {
  it("moneyToPaise and paiseToMoney round trip", () => {
    expect(moneyToPaise("1049.00")).toBe(104900);
    expect(moneyToPaise("0.05")).toBe(5);
    expect(paiseToMoney(104900)).toBe("1049.00");
    expect(paiseToMoney(5)).toBe("0.05");
    expect(paiseToMoney(-1)).toBe("-0.01");
    expect(paiseToMoney(0)).toBe("0.00");
  });

  it("paiseToMoney refuses a fraction of a paisa", () => {
    expect(() => paiseToMoney(1.5)).toThrow(RangeError);
  });
});
