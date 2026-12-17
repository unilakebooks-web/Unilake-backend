import { describe, it, expect, vi } from "vitest";

vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({
  config: {
    razorpay: {
      razorpayKeyId: "rzp_test_unit_key_id",
      razorpayKeySecret: "unit-key-secret",
      razorpayWebhookSecret: "unit-webhook-secret",
    },
  },
}));

import { Prisma } from "../../src/generated/prisma/client.js";
import { paymentMatchesOrder } from "../../src/utils/paymentMatch.js";
import { toSmallestUnit } from "../../src/lib/razorpay.js";

const order = (amount: string | number, currency = "INR") => ({
  amount: new Prisma.Decimal(amount),
  currency,
});

describe("paymentMatchesOrder", () => {
  it("accepts the exact amount and currency, with and without a refunded field", () => {
    const o = order("999.00");
    expect(
      paymentMatchesOrder(
        { amount: 99900, currency: "INR", amount_refunded: 0 },
        o
      )
    ).toBe(true);
    expect(paymentMatchesOrder({ amount: 99900, currency: "INR" }, o)).toBe(
      true
    );
    expect(
      paymentMatchesOrder(
        { amount: 99900, currency: "INR", amount_refunded: null },
        o
      )
    ).toBe(true);
  });

  it("refuses one unit lower or higher", () => {
    const o = order("999.00");
    expect(paymentMatchesOrder({ amount: 99899, currency: "INR" }, o)).toBe(
      false
    );
    expect(paymentMatchesOrder({ amount: 99901, currency: "INR" }, o)).toBe(
      false
    );
  });

  it("refuses a wrong or missing currency", () => {
    const o = order("999.00");
    expect(paymentMatchesOrder({ amount: 99900, currency: "USD" }, o)).toBe(
      false
    );
    expect(paymentMatchesOrder({ amount: 99900, currency: "inr" }, o)).toBe(
      false
    );
    expect(paymentMatchesOrder({ amount: 99900 }, o)).toBe(false);
  });

  it("refuses a missing, empty or non-numeric amount", () => {
    const o = order("999.00");
    expect(paymentMatchesOrder({ currency: "INR" }, o)).toBe(false);
    expect(paymentMatchesOrder({ amount: null, currency: "INR" }, o)).toBe(
      false
    );
    expect(paymentMatchesOrder({ amount: "", currency: "INR" }, o)).toBe(false);
    expect(paymentMatchesOrder({ amount: "abc", currency: "INR" }, o)).toBe(
      false
    );
    expect(paymentMatchesOrder({ amount: {}, currency: "INR" }, o)).toBe(false);
  });

  it("refuses a missing amount even for a zero-amount order", () => {
    expect(paymentMatchesOrder({ currency: "INR" }, order("0"))).toBe(false);
    expect(
      paymentMatchesOrder({ amount: null, currency: "INR" }, order("0"))
    ).toBe(false);
  });

  it("treats the amount as the same whether it is a number or a numeric string", () => {
    const o = order("999.00");
    expect(paymentMatchesOrder({ amount: "99900", currency: "INR" }, o)).toBe(
      true
    );
    expect(paymentMatchesOrder({ amount: "99901", currency: "INR" }, o)).toBe(
      false
    );
    expect(
      paymentMatchesOrder(
        { amount: 99900, currency: "INR", amount_refunded: "0" },
        o
      )
    ).toBe(true);
  });

  it("refuses a capture with anything refunded", () => {
    const o = order("999.00");
    expect(
      paymentMatchesOrder(
        { amount: 99900, currency: "INR", amount_refunded: 1 },
        o
      )
    ).toBe(false);
    expect(
      paymentMatchesOrder(
        { amount: 99900, currency: "INR", amount_refunded: "99900" },
        o
      )
    ).toBe(false);
    expect(
      paymentMatchesOrder(
        { amount: 99900, currency: "INR", amount_refunded: "x" },
        o
      )
    ).toBe(false);
  });

  it("converts two-decimal currencies like checkout does", () => {
    expect(
      paymentMatchesOrder(
        { amount: 1499, currency: "USD" },
        order("14.99", "USD")
      )
    ).toBe(true);
    expect(
      paymentMatchesOrder(
        { amount: 1500, currency: "USD" },
        order("14.99", "USD")
      )
    ).toBe(false);
    expect(
      paymentMatchesOrder(
        { amount: 1499, currency: "INR" },
        order("14.99", "USD")
      )
    ).toBe(false);
  });

  it("converts zero-decimal and three-decimal currencies like checkout does", () => {
    expect(
      paymentMatchesOrder(
        { amount: 1000, currency: "JPY" },
        order("1000", "JPY")
      )
    ).toBe(true);
    expect(
      paymentMatchesOrder(
        { amount: 100000, currency: "JPY" },
        order("1000", "JPY")
      )
    ).toBe(false);
    expect(
      paymentMatchesOrder(
        { amount: 10500, currency: "KWD" },
        order("10.500", "KWD")
      )
    ).toBe(true);
    expect(
      paymentMatchesOrder(
        { amount: 1050, currency: "KWD" },
        order("10.500", "KWD")
      )
    ).toBe(false);
  });

  it("is not thrown off by float rounding in the major-unit value", () => {
    // 0.1 + 0.2 is 0.30000000000000004 as a float; the Decimal value is exactly 0.30.
    const sum = 0.1 + 0.2;
    expect(
      paymentMatchesOrder(
        { amount: 30, currency: "INR" },
        { amount: { toNumber: () => sum }, currency: "INR" }
      )
    ).toBe(true);
    expect(
      paymentMatchesOrder({ amount: 30, currency: "INR" }, order("0.30"))
    ).toBe(true);
    // 1.005 style values: the conversion rounds the same way for both sides.
    expect(
      paymentMatchesOrder({ amount: 1499, currency: "INR" }, order("14.99"))
    ).toBe(true);
    expect(
      paymentMatchesOrder({ amount: 99900, currency: "INR" }, order(999))
    ).toBe(true);
  });

  it("refuses an order whose amount cannot be converted", () => {
    expect(
      paymentMatchesOrder(
        { amount: 0, currency: "INR" },
        { amount: { toNumber: () => -5 }, currency: "INR" }
      )
    ).toBe(false);
    expect(
      paymentMatchesOrder(
        { amount: 0, currency: "INR" },
        { amount: { toNumber: () => NaN }, currency: "INR" }
      )
    ).toBe(false);
  });

  it("agrees with the comparison the customer-page confirmation makes", () => {
    // The confirmation compares currency, Number(amount) to toSmallestUnit(order amount) and
    // Number(amount_refunded ?? 0) to zero; this re-states it so the two cannot drift apart.
    const confirmation = (
      p: { amount: unknown; currency: string; amount_refunded?: unknown },
      o: { amount: Prisma.Decimal; currency: string }
    ) =>
      p.currency === o.currency &&
      Number(p.amount) === toSmallestUnit(o.amount.toNumber(), o.currency) &&
      Number(p.amount_refunded ?? 0) === 0;
    const cases: Array<
      [
        { amount: unknown; currency: string; amount_refunded?: unknown },
        ReturnType<typeof order>,
      ]
    > = [
      [{ amount: 99900, currency: "INR", amount_refunded: 0 }, order("999.00")],
      [{ amount: "99900", currency: "INR" }, order("999")],
      [{ amount: 99901, currency: "INR" }, order("999.00")],
      [
        { amount: 1499, currency: "USD", amount_refunded: 0 },
        order("14.99", "USD"),
      ],
      [{ amount: 1499, currency: "EUR" }, order("14.99", "USD")],
      [
        { amount: 99900, currency: "INR", amount_refunded: 500 },
        order("999.00"),
      ],
      [{ amount: 1000, currency: "JPY" }, order("1000", "JPY")],
      [{ amount: 10500, currency: "KWD" }, order("10.5", "KWD")],
    ];
    for (const [p, o] of cases) {
      expect(paymentMatchesOrder(p, o)).toBe(confirmation(p, o));
    }
  });
});
