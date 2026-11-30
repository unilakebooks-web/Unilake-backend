import { describe, it, expect } from "vitest";
import {
  couponBatchStatusBodySchema,
  listCouponsQuerySchema,
} from "../../src/validators/coupon.schema.js";

describe("coupon list groupBatches", () => {
  it("is off unless asked, and reads the text values of a query string", () => {
    expect(listCouponsQuerySchema.parse({}).groupBatches).toBeUndefined();
    expect(
      listCouponsQuerySchema.parse({ groupBatches: "true" }).groupBatches
    ).toBe(true);
    expect(
      listCouponsQuerySchema.parse({ groupBatches: "false" }).groupBatches
    ).toBe(false);
  });

  it("refuses anything else", () => {
    for (const bad of ["yes", "1", "TRUE", ""]) {
      expect(
        listCouponsQuerySchema.safeParse({ groupBatches: bad }).success
      ).toBe(false);
    }
  });
});

describe("batch status body", () => {
  it("needs an explicit true or false", () => {
    expect(couponBatchStatusBodySchema.parse({ isActive: true }).isActive).toBe(
      true
    );
    expect(
      couponBatchStatusBodySchema.parse({ isActive: false }).isActive
    ).toBe(false);
    expect(couponBatchStatusBodySchema.safeParse({}).success).toBe(false);
    expect(
      couponBatchStatusBodySchema.safeParse({ isActive: "false" }).success
    ).toBe(false);
  });
});
