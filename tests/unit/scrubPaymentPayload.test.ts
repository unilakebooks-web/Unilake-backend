import { describe, it, expect } from "vitest";
import { scrubPaymentPayload } from "../../src/utils/scrubPaymentPayload.js";

describe("scrubPaymentPayload", () => {
  it("keeps ids, amounts and the paths the payment checks read, drops the person", () => {
    const out = scrubPaymentPayload({
      entity: "event",
      event: "order.paid",
      payload: {
        payment: {
          entity: {
            id: "pay_1",
            order_id: "rzp_1",
            amount: 49900,
            email: "p@example.com",
            contact: "+910000000000",
            vpa: "p@bank",
            notes: { name: "Parent" },
            card: { name: "Parent", last4: "1111" },
            acquirer_data: { rrn: "1" },
          },
        },
        order: { entity: { id: "rzp_1", status: "paid", receipt: "r" } },
      },
    });
    expect(out).toEqual({
      entity: "event",
      event: "order.paid",
      payload: {
        payment: { entity: { id: "pay_1", order_id: "rzp_1", amount: 49900 } },
        order: { entity: { id: "rzp_1", status: "paid" } },
      },
    });
  });

  it("drops courier scans and any unknown field", () => {
    expect(
      scrubPaymentPayload({
        awb: "A",
        current_status: "Delivered",
        scans: [{ location: "Home street" }],
        consignee_name: "Parent",
      })
    ).toEqual({ awb: "A", current_status: "Delivered" });
  });

  it.each([null, undefined, "text", 5, ["a"]])(
    "gives an empty object for %s",
    (value) => {
      expect(scrubPaymentPayload(value)).toEqual({});
    }
  );

  it("is the same when run twice", () => {
    const once = scrubPaymentPayload({
      event: "x",
      payload: { payment: { entity: { id: "1", email: "e" } } },
    });
    expect(scrubPaymentPayload(once)).toEqual(once);
  });
});
