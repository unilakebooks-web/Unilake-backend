import { describe, it, expect } from "vitest";
import { minimisePaymentPayload } from "../../src/lib/webhookPayload.js";

const PERSONAL = {
  email: "a@example.com",
  contact: "+919999999999",
  card: { last4: "1111", name: "A Person" },
  card_id: "card_1",
  vpa: "a@upi",
  bank: "HDFC",
  wallet: "paytm",
  notes: { address: "1 Street" },
  acquirer_data: { rrn: "1" },
  customer_id: "cust_1",
  token_id: "token_1",
  description: "for A",
};

const full = {
  entity: "event",
  account_id: "acc_1",
  event: "order.paid",
  contains: ["payment", "order"],
  created_at: 1,
  extra: "x",
  payload: {
    payment: {
      entity: {
        id: "pay_1",
        order_id: "order_1",
        amount: 100,
        currency: "INR",
        status: "captured",
        method: "card",
        amount_refunded: 0,
        error_code: null,
        fee: 2,
        tax: 0,
        ...PERSONAL,
      },
    },
    order: {
      entity: {
        id: "order_1",
        amount: 100,
        amount_paid: 100,
        status: "paid",
        receipt: "r1",
        notes: [],
      },
    },
    customer: { entity: { email: "a@example.com" } },
  },
};

describe("minimisePaymentPayload", () => {
  it("keeps the listed fields only", () => {
    expect(minimisePaymentPayload(full)).toEqual({
      entity: "event",
      account_id: "acc_1",
      event: "order.paid",
      contains: ["payment", "order"],
      created_at: 1,
      payload: {
        payment: {
          entity: {
            id: "pay_1",
            order_id: "order_1",
            amount: 100,
            currency: "INR",
            status: "captured",
            method: "card",
            amount_refunded: 0,
            error_code: null,
            fee: 2,
            tax: 0,
          },
        },
        order: {
          entity: {
            id: "order_1",
            amount: 100,
            amount_paid: 100,
            status: "paid",
            receipt: "r1",
          },
        },
      },
    });
  });

  it("does not change the message it was given", () => {
    const copy = structuredClone(full);
    minimisePaymentPayload(copy);
    expect(copy).toEqual(full);
  });

  it("keeps the ids of refund and dispute messages", () => {
    const out = minimisePaymentPayload({
      payload: {
        refund: {
          entity: {
            id: "rfnd_1",
            payment_id: "pay_1",
            amount: 5,
            notes: { a: 1 },
          },
        },
        dispute: {
          entity: {
            id: "disp_1",
            payment_id: "pay_1",
            phase: "chargeback",
            evidence: {},
          },
        },
      },
    });
    expect(out).toEqual({
      payload: {
        refund: { entity: { id: "rfnd_1", payment_id: "pay_1", amount: 5 } },
        dispute: {
          entity: { id: "disp_1", payment_id: "pay_1", phase: "chargeback" },
        },
      },
    });
  });

  it("drops a nested object found under a listed name", () => {
    expect(
      minimisePaymentPayload({
        payload: { payment: { entity: { id: "p", method: { email: "x" } } } },
      })
    ).toEqual({ payload: { payment: { entity: { id: "p" } } } });
  });

  it("copes with missing, null and odd shapes", () => {
    for (const odd of [null, undefined, "text", 3, []]) {
      expect(minimisePaymentPayload(odd)).toEqual({});
    }
    expect(minimisePaymentPayload({ event: "x" })).toEqual({ event: "x" });
    expect(minimisePaymentPayload({ payload: null })).toEqual({});
    expect(
      minimisePaymentPayload({
        payload: { payment: null, order: { entity: [] } },
      })
    ).toEqual({ payload: {} });
  });

  it("is the same when applied twice", () => {
    const once = minimisePaymentPayload(full);
    expect(minimisePaymentPayload(once)).toEqual(once);
  });
});
