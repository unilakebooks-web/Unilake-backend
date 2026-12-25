// With the new billing on, a paid preview credit ends at its valid till time: not shown to a buyer and not given to
// a payment after it, even to the order that held it. With the switch off the old grace for a payment window that
// was opened before the end still holds.
import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({
  paidPreview: { findMany: vi.fn(), updateMany: vi.fn(), findUnique: vi.fn() },
  billingDocument: { findFirst: vi.fn() },
}));
const mocks = vi.hoisted(() => ({ flag: vi.fn() }));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/services/billing/billingFlag.js", () => ({
  isGstBillingEnabled: mocks.flag,
}));

import {
  findUsableCredit,
  holdCreditInTx,
  useCreditInTx,
} from "../../src/services/paidPreviewCredit.service.js";

const END = new Date("2099-07-15T18:29:59.999Z"); // 23:59:59.999 India time on 15 July
const session = { id: "s1", userId: "u1", comicId: "c1" };

beforeEach(() => {
  vi.resetAllMocks();
  db.paidPreview.findMany.mockResolvedValue([]);
  db.paidPreview.updateMany.mockResolvedValue({ count: 1 });
  db.paidPreview.findUnique.mockResolvedValue({ receiptDocumentId: null });
  db.billingDocument.findFirst.mockResolvedValue(null);
});

/** The conditions of the where clause, as text, so a test reads what the query asks for. */
const asked = (call: unknown) => JSON.stringify(call);

describe("useCreditInTx", () => {
  it("with the switch on asks for a credit that ends after the time of the payment", async () => {
    mocks.flag.mockResolvedValue(true);
    expect(await useCreditInTx(db as never, "pp1", "o1", END)).toBe(true);
    const where = db.paidPreview.updateMany.mock.calls[0]![0].where;
    expect(where).toMatchObject({ id: "pp1", status: "PAID" });
    expect(asked(where.AND)).toContain(
      JSON.stringify({ expiresAt: { gt: END } })
    );
  });

  it("uses the moment of the call when the payment time is not known", async () => {
    mocks.flag.mockResolvedValue(true);
    await useCreditInTx(db as never, "pp1", "o1");
    const { AND } = db.paidPreview.updateMany.mock.calls[0]![0].where;
    const gt = AND[1].expiresAt.gt as Date;
    expect(Date.now() - gt.getTime()).toBeLessThan(5_000);
  });

  it("with the switch off asks no more than before", async () => {
    mocks.flag.mockResolvedValue(false);
    await useCreditInTx(db as never, "pp1", "o1", END);
    const { AND } = db.paidPreview.updateMany.mock.calls[0]![0].where;
    expect(asked(AND)).not.toContain("expiresAt");
  });

  it("says false for an advance the team refunded with a Refund Voucher, and takes nothing", async () => {
    mocks.flag.mockResolvedValue(true);
    db.paidPreview.findUnique.mockResolvedValue({ receiptDocumentId: "rv1" });
    db.billingDocument.findFirst.mockResolvedValue({ id: "rfv1" });
    expect(await useCreditInTx(db as never, "pp1", "o1", END)).toBe(false);
    expect(db.billingDocument.findFirst.mock.calls[0]![0].where).toEqual({
      docType: "RFV",
      linkedDocumentId: "rv1",
      status: "ISSUED",
    });
    expect(db.paidPreview.updateMany).not.toHaveBeenCalled();
  });

  it("looks for no Refund Voucher when the purchase has no voucher", async () => {
    mocks.flag.mockResolvedValue(true);
    await useCreditInTx(db as never, "pp1", "o1", END);
    expect(db.billingDocument.findFirst).not.toHaveBeenCalled();
  });

  it("says false when nothing was updated, so the order is cancelled and refunded", async () => {
    mocks.flag.mockResolvedValue(true);
    db.paidPreview.updateMany.mockResolvedValue({ count: 0 });
    expect(await useCreditInTx(db as never, "pp1", "o1", END)).toBe(false);
  });
});

describe("the credit a buyer is shown and takes", () => {
  const credit = (call: number) =>
    asked(db.paidPreview.findMany.mock.calls[call]![0].where);

  it("with the switch on, the order that held the credit gets no time past the end", async () => {
    mocks.flag.mockResolvedValue(true);
    await findUsableCredit(
      session,
      new Date("2099-07-16T00:10:00+05:30"),
      "o1"
    );
    expect(credit(0)).not.toContain("heldOrderId");
    expect(credit(0)).toContain(
      '"expiresAt":{"gt":"2099-07-15T18:40:00.000Z"}'
    );
  });

  it("with the switch off, an order that held it still gets the window it opened before the end", async () => {
    mocks.flag.mockResolvedValue(false);
    await findUsableCredit(
      session,
      new Date("2099-07-16T00:10:00+05:30"),
      "o1"
    );
    expect(credit(0)).toContain('"heldOrderId":"o1"');
  });

  it("without an order there is one rule: not ended, and the switch is not read", async () => {
    await findUsableCredit(session, new Date("2099-07-16T00:10:00+05:30"));
    expect(credit(0)).not.toContain("heldOrderId");
    expect(mocks.flag).not.toHaveBeenCalled();
  });

  it("a hold is refused after the end when the switch is on, and read through the same transaction", async () => {
    mocks.flag.mockResolvedValue(true);
    await holdCreditInTx(db as never, "pp1", "o1");
    expect(mocks.flag).toHaveBeenCalledWith(db);
    const hold = db.paidPreview.updateMany.mock.calls[1]![0].where;
    expect(asked(hold)).not.toContain("heldOrderId");
    expect(asked(hold)).toContain('"expiresAt":{"gt"');
  });
});
