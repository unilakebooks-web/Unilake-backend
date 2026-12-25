// The Bill of Supply of a paid book in the new numbering: its money, its place of supply and when it is made
// (no database, no network).
import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  issue: vi.fn(),
  flag: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: {} }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/services/billing/billingFlag.js", () => ({
  isGstBillingEnabled: mocks.flag,
}));
vi.mock("../../src/services/billing/billingDocument.service.js", () => ({
  issueDocumentInTx: mocks.issue,
  sessionStringOf: (id: string) => id.slice(0, 8),
}));

import type { Prisma } from "../../src/generated/prisma/client.js";
import {
  billOfSupplyAmounts,
  issueBillOfSupplyInTx,
  placeOfSupplyOf,
} from "../../src/services/billing/billOfSupplyDocument.service.js";

const dec = (value: string) => ({
  toFixed: (digits: number) => Number(value).toFixed(digits),
  gt: (other: number) => Number(value) > other,
});

describe("billOfSupplyAmounts: the worked cases of the accountant's guide", () => {
  it("hardcover, 200 offer, 49 advance, no coupon: 1,200 less 151 is 1,049, less 49 leaves 1,000", () => {
    expect(
      billOfSupplyAmounts({
        amount: "1000.00",
        listAmount: "1200.00",
        advance: "49.00",
      })
    ).toEqual({
      basePrice: "1200.00",
      discount: "151.00",
      advanceAdjusted: "49.00",
      balancePaid: "1000.00",
      grandTotal: "1049.00",
    });
  });

  it("softcover, 100 offer, 49 advance: 700 less 51 is 649, less 49 leaves 600", () => {
    expect(
      billOfSupplyAmounts({
        amount: "600.00",
        listAmount: "700.00",
        advance: "49.00",
      })
    ).toMatchObject({
      discount: "51.00",
      grandTotal: "649.00",
      balancePaid: "600.00",
    });
  });

  it("softcover, 49 offer equal to the advance: no discount, balance 651", () => {
    expect(
      billOfSupplyAmounts({
        amount: "651.00",
        listAmount: "700.00",
        advance: "49.00",
      })
    ).toMatchObject({
      discount: "0.00",
      grandTotal: "700.00",
      balancePaid: "651.00",
    });
  });

  it("a direct order with a 100 coupon has no advance rows", () => {
    expect(
      billOfSupplyAmounts({
        amount: "1100.00",
        listAmount: "1200.00",
        advance: "0.00",
      })
    ).toEqual({
      basePrice: "1200.00",
      discount: "100.00",
      advanceAdjusted: "0.00",
      balancePaid: "1100.00",
      grandTotal: "1100.00",
    });
  });

  it("an order with no saved list price shows what was paid and no discount", () => {
    expect(
      billOfSupplyAmounts({
        amount: "999.00",
        listAmount: null,
        advance: "0.00",
      })
    ).toMatchObject({
      basePrice: "999.00",
      discount: "0.00",
      grandTotal: "999.00",
    });
  });

  it("a list price below what was paid is never shown as a negative discount", () => {
    expect(
      billOfSupplyAmounts({
        amount: "1000.00",
        listAmount: "900.00",
        advance: "0.00",
      })
    ).toMatchObject({ basePrice: "1000.00", discount: "0.00" });
  });

  it("keeps paise exact", () => {
    expect(
      billOfSupplyAmounts({
        amount: "1000.10",
        listAmount: "1200.30",
        advance: "49.05",
      })
    ).toMatchObject({
      discount: "151.15",
      grandTotal: "1049.15",
      balancePaid: "1000.10",
    });
  });
});

describe("placeOfSupplyOf", () => {
  it("matches a state by name and gives its official name and code", () => {
    expect(placeOfSupplyOf("Karnataka")).toEqual({
      stateName: "Karnataka",
      stateCode: "29",
    });
    expect(placeOfSupplyOf("  orissa ")).toEqual({
      stateName: "Odisha",
      stateCode: "21",
    });
    expect(placeOfSupplyOf("UTTAR PRADESH")).toEqual({
      stateName: "Uttar Pradesh",
      stateCode: "09",
    });
  });

  it("keeps a text it does not know as written, with no code, and never reads it as Uttar Pradesh", () => {
    const place = placeOfSupplyOf("Atlantis");
    expect(place).toEqual({ stateName: "Atlantis", stateCode: "" });
    expect(place.stateCode).not.toBe("09");
  });

  it("with no text uses the buyer's own state when it is known, else says it was not provided", () => {
    const buyer = { stateName: "Delhi", stateCode: "07" };
    expect(placeOfSupplyOf(null, buyer)).toEqual(buyer);
    expect(placeOfSupplyOf("   ", buyer)).toEqual(buyer);
    expect(placeOfSupplyOf(undefined)).toEqual({
      stateName: "Not provided",
      stateCode: "",
    });
  });

  it("a typed unknown text wins over the buyer's state (a gift is billed where it is delivered)", () => {
    expect(
      placeOfSupplyOf("Atlantis", { stateName: "Delhi", stateCode: "07" })
    ).toEqual({ stateName: "Atlantis", stateCode: "" });
  });
});

function fakeTx(order: Record<string, unknown>, receipt: unknown = null) {
  return {
    order: {
      findUniqueOrThrow: vi.fn().mockResolvedValue(order),
      findUnique: vi.fn().mockResolvedValue(order),
      update: vi.fn().mockResolvedValue({}),
    },
    billingDocument: {
      findFirst: vi.fn().mockResolvedValueOnce(receipt).mockResolvedValue(null),
    },
    user: { findUnique: vi.fn().mockResolvedValue({ name: "Account Name" }) },
    paidPreview: {
      findUnique: vi.fn().mockResolvedValue({
        receiptDocumentId: receipt ? "rv-1" : null,
      }),
    },
  };
}

const orderRow = (over: Record<string, unknown> = {}) => ({
  id: "order-1",
  amount: dec("1000"),
  listAmount: dec("1200"),
  previewAdvance: dec("49"),
  paidPreviewId: "preview-1",
  coverType: "HARDCOVER",
  orderSessionId: "11111111-2222-3333-4444-555555555555",
  razorpayPaymentId: "pay_1",
  shippingName: null,
  shippingLine1: "12 Park Road",
  shippingLine2: null,
  shippingCity: "Bengaluru",
  shippingState: "Karnataka",
  shippingZip: "560001",
  shippingPhone: " 9876543210 ",
  orderSession: {
    childName: "Kiansh",
    userId: "user-1",
    comic: { title: "Little Book of Profession" },
  },
  ...over,
});

const receipt = {
  id: "rv-1",
  serial: "RV-26-27-00001",
  paidPreviewId: "preview-1",
  stateName: "Delhi",
  stateCode: "07",
};

const ISSUED_AT = new Date("2026-12-29T10:00:00Z");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.flag.mockResolvedValue(true);
  mocks.issue.mockResolvedValue({
    document: { id: "doc-1", serial: "BOS-26-27-00001" },
    created: true,
  });
});

describe("issueBillOfSupplyInTx", () => {
  it("does nothing with the switch off for an order with no advance: no document, the old number is used", async () => {
    mocks.flag.mockResolvedValue(false);
    const tx = fakeTx(
      orderRow({ previewAdvance: dec("0"), paidPreviewId: null })
    );
    expect(
      await issueBillOfSupplyInTx(
        tx as unknown as Prisma.TransactionClient,
        "order-1",
        ISSUED_AT
      )
    ).toBeNull();
    expect(tx.order.findUniqueOrThrow).not.toHaveBeenCalled();
    expect(mocks.issue).not.toHaveBeenCalled();
  });

  it("with the switch off reads nothing more for an order the caller knows has no paid preview", async () => {
    mocks.flag.mockResolvedValue(false);
    const tx = fakeTx(
      orderRow({ previewAdvance: dec("0"), paidPreviewId: null })
    );
    expect(
      await issueBillOfSupplyInTx(
        tx as unknown as Prisma.TransactionClient,
        "order-1",
        ISSUED_AT,
        null
      )
    ).toBeNull();
    expect(tx.order.findUnique).not.toHaveBeenCalled();
    expect(tx.paidPreview.findUnique).not.toHaveBeenCalled();
    expect(tx.order.findUniqueOrThrow).not.toHaveBeenCalled();
    expect(mocks.issue).not.toHaveBeenCalled();
  });

  it("with the switch off and a paid preview known still looks for its voucher", async () => {
    mocks.flag.mockResolvedValue(false);
    const tx = fakeTx(orderRow(), receipt);
    const made = await issueBillOfSupplyInTx(
      tx as unknown as Prisma.TransactionClient,
      "order-1",
      ISSUED_AT,
      "preview-1"
    );
    expect(made).toEqual({ id: "doc-1", created: true });
    expect(tx.order.findUnique).toHaveBeenCalled();
  });

  it("with the switch off still bills a book bought with the advance of a voucher in the new numbering", async () => {
    mocks.flag.mockResolvedValue(false);
    const tx = fakeTx(orderRow(), receipt);
    const made = await issueBillOfSupplyInTx(
      tx as unknown as Prisma.TransactionClient,
      "order-1",
      ISSUED_AT
    );
    expect(made).toEqual({ id: "doc-1", created: true });
    const params = mocks.issue.mock.calls[0]![1];
    expect(params.links.linkedDocumentId).toBe("rv-1");
    expect(params.pdf.advanceRefSerial).toBe("RV-26-27-00001");
  });

  it("with the switch off keeps the old bill for an advance that has no voucher", async () => {
    mocks.flag.mockResolvedValue(false);
    const tx = fakeTx(orderRow(), null);
    expect(
      await issueBillOfSupplyInTx(
        tx as unknown as Prisma.TransactionClient,
        "order-1",
        ISSUED_AT
      )
    ).toBeNull();
    expect(mocks.issue).not.toHaveBeenCalled();
  });

  it("keeps the old bill when the advance it would cite was refunded by a Refund Voucher", async () => {
    const tx = fakeTx(orderRow(), receipt);
    tx.billingDocument.findFirst
      .mockReset()
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce({ serial: "RFV-26-27-00001" });
    expect(
      await issueBillOfSupplyInTx(
        tx as unknown as Prisma.TransactionClient,
        "order-1",
        ISSUED_AT
      )
    ).toBeNull();
    expect(mocks.issue).not.toHaveBeenCalled();
    expect(tx.order.update).not.toHaveBeenCalled();
  });

  it("with an advance: cites the voucher, links it and deducts the advance", async () => {
    const tx = fakeTx(orderRow(), receipt);
    const made = await issueBillOfSupplyInTx(
      tx as unknown as Prisma.TransactionClient,
      "order-1",
      ISSUED_AT
    );
    expect(made).toEqual({ id: "doc-1", created: true });
    const params = mocks.issue.mock.calls[0]![1];
    expect(params.docType).toBe("BOS");
    expect(params.issueDate).toBe(ISSUED_AT);
    expect(params.links).toEqual({
      orderId: "order-1",
      orderSessionId: "11111111-2222-3333-4444-555555555555",
      razorpayPaymentId: "pay_1",
      paidPreviewId: "preview-1",
      linkedDocumentId: "rv-1",
    });
    expect(params.amounts).toEqual({
      basePrice: "1200.00",
      discount: "151.00",
      advanceAdjusted: "49.00",
      balancePaid: "1000.00",
      grandTotal: "1049.00",
    });
    expect(params.pdf).toMatchObject({
      description: "Kiansh",
      hsnOrSac: "4903",
      amount: "1200.00",
      discount: "151.00",
      grandTotal: "1049.00",
      advanceRefSerial: "RV-26-27-00001",
      lessAdvance: "49.00",
      balancePayable: "1000.00",
      placeOfSupply: { stateName: "Karnataka", stateCode: "29" },
    });
    expect(params.pdf.customer).toMatchObject({
      name: "Account Name",
      contact: "9876543210",
      addressLines: ["12 Park Road", "Bengaluru - 560001"],
    });
    expect(params.file).toMatchObject({
      childName: "Kiansh",
      coverType: "HARDCOVER",
      bookTitles: ["Little Book of Profession"],
      sessionString: "11111111",
    });
    // The order carries the new serial where the rest of the system looks for a bill.
    expect(tx.order.update).toHaveBeenCalledWith({
      where: { id: "order-1" },
      data: {
        billNumber: "BOS-26-27-00001",
        billIssuedAt: ISSUED_AT,
        billBookTitle: "Little Book of Profession",
      },
    });
  });

  it("a direct order has no advance rows, no link and no advance reference", async () => {
    const tx = fakeTx(
      orderRow({
        amount: dec("1100"),
        previewAdvance: dec("0"),
        paidPreviewId: null,
        shippingName: "Asha Rao",
      })
    );
    await issueBillOfSupplyInTx(
      tx as unknown as Prisma.TransactionClient,
      "order-1",
      ISSUED_AT
    );
    const params = mocks.issue.mock.calls[0]![1];
    expect(params.links).toEqual({
      orderId: "order-1",
      orderSessionId: "11111111-2222-3333-4444-555555555555",
      razorpayPaymentId: "pay_1",
    });
    expect(params.amounts).toMatchObject({
      advanceAdjusted: "0.00",
      balancePaid: "1100.00",
      grandTotal: "1100.00",
      discount: "100.00",
    });
    expect(params.pdf.advanceRefSerial).toBeUndefined();
    expect(params.pdf.lessAdvance).toBeUndefined();
    expect(params.pdf.customer.name).toBe("Asha Rao");
    expect(tx.user.findUnique).not.toHaveBeenCalled();
  });

  it("a book bought with a preview that has no voucher keeps the old bill: null, nothing issued", async () => {
    const tx = fakeTx(orderRow(), null);
    expect(
      await issueBillOfSupplyInTx(
        tx as unknown as Prisma.TransactionClient,
        "order-1",
        ISSUED_AT
      )
    ).toBeNull();
    expect(mocks.issue).not.toHaveBeenCalled();
    expect(tx.order.update).not.toHaveBeenCalled();
  });

  it("a voucher already settled by an earlier bill is cited without a second link", async () => {
    const tx = fakeTx(orderRow(), receipt);
    tx.billingDocument.findFirst
      .mockReset()
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(null) // no Refund Voucher
      .mockResolvedValueOnce({ id: "earlier-bos" });
    await issueBillOfSupplyInTx(
      tx as unknown as Prisma.TransactionClient,
      "order-1",
      ISSUED_AT
    );
    const params = mocks.issue.mock.calls[0]![1];
    expect(params.links.linkedDocumentId).toBeUndefined();
    expect(params.links.paidPreviewId).toBeUndefined();
    expect(params.pdf.advanceRefSerial).toBe("RV-26-27-00001");
  });

  it("an unknown delivery state is kept as written", async () => {
    const tx = fakeTx(
      orderRow({
        amount: dec("1100"),
        previewAdvance: dec("0"),
        paidPreviewId: null,
        shippingState: "Atlantis",
      })
    );
    await issueBillOfSupplyInTx(
      tx as unknown as Prisma.TransactionClient,
      "order-1",
      ISSUED_AT
    );
    expect(mocks.issue.mock.calls[0]![1].pdf.placeOfSupply).toEqual({
      stateName: "Atlantis",
      stateCode: "",
    });
  });

  it("does not touch the order again when the document was already there", async () => {
    mocks.issue.mockResolvedValue({
      document: { id: "doc-1", serial: "BOS-26-27-00001" },
      created: false,
    });
    const tx = fakeTx(orderRow(), receipt);
    expect(
      await issueBillOfSupplyInTx(
        tx as unknown as Prisma.TransactionClient,
        "order-1",
        ISSUED_AT
      )
    ).toEqual({ id: "doc-1", created: false });
    expect(tx.order.update).not.toHaveBeenCalled();
  });
});
