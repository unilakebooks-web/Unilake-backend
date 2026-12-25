// The Receipt Voucher and the Tax Invoice of a paid preview: when they are made, what goes on them, and the
// tax split. No database; the issuing itself is replaced.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "../../src/generated/prisma/client.js";

const mocks = vi.hoisted(() => ({
  flag: vi.fn(),
  issue: vi.fn(),
}));
const tx = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  paidPreview: { findUniqueOrThrow: vi.fn(), update: vi.fn() },
  user: { findUnique: vi.fn() },
  billingDocument: { findUnique: vi.fn(), findFirst: vi.fn() },
}));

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

import {
  issueReceiptVoucherInTx,
  issueTaxInvoiceInTx,
} from "../../src/services/billing/previewDocuments.service.js";

const PAID_AT = new Date("2026-12-25T12:30:00Z");
const EXPIRES = new Date("2027-01-24T18:29:59.999Z"); // 23:59:59 IST on 24 Jan

const session = {
  childName: "Kiansh",
  shippingName: "Asha Sharma",
  shippingPhone: "9876543210",
  comic: { title: "Little Book of Profession" },
};
const previewRow = (changes: Record<string, unknown> = {}) => ({
  fee: new Prisma.Decimal(49),
  userId: "u1",
  orderSessionId: "0123456789abcdef",
  placeOfSupplyState: "Karnataka",
  placeOfSupplyStateCode: "29",
  orderSession: session,
  ...changes,
});
const receiptArgs = {
  paidPreviewId: "pp1",
  razorpayPaymentId: "pay_1",
  paidAt: PAID_AT,
  expiresAt: EXPIRES,
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.flag.mockResolvedValue(true);
  tx.billingDocument.findFirst.mockResolvedValue(null);
  mocks.issue.mockImplementation(async (_tx, p) => ({
    document: { id: "doc1", serial: "X", ...p },
    created: true,
  }));
});

describe("issueReceiptVoucherInTx", () => {
  it("does nothing while the new billing is off", async () => {
    mocks.flag.mockResolvedValue(false);
    expect(await issueReceiptVoucherInTx(tx as never, receiptArgs)).toBeNull();
    expect(mocks.issue).not.toHaveBeenCalled();
    expect(tx.paidPreview.findUniqueOrThrow).not.toHaveBeenCalled();
  });

  it("does nothing for a purchase with no place of supply (made before the state was asked)", async () => {
    tx.paidPreview.findUniqueOrThrow.mockResolvedValue(
      previewRow({ placeOfSupplyState: null, placeOfSupplyStateCode: null })
    );
    expect(await issueReceiptVoucherInTx(tx as never, receiptArgs)).toBeNull();
    expect(mocks.issue).not.toHaveBeenCalled();
  });

  it("issues an exempt voucher for the fee, dated at the capture, with the customer's state", async () => {
    tx.paidPreview.findUniqueOrThrow.mockResolvedValue(previewRow());

    const out = await issueReceiptVoucherInTx(tx as never, receiptArgs);

    expect(out).toEqual({ id: "doc1", created: true });
    const p = mocks.issue.mock.calls[0]![1];
    expect(p).toMatchObject({
      docType: "RV",
      issueDate: PAID_AT,
      links: {
        paidPreviewId: "pp1",
        orderSessionId: "0123456789abcdef",
        razorpayPaymentId: "pay_1",
      },
      amounts: { basePrice: "49.00", grandTotal: "49.00" },
    });
    expect(p.pdf).toMatchObject({
      customer: {
        name: "Asha Sharma",
        stateName: "Karnataka",
        stateCode: "29",
        contact: "9876543210",
      },
      placeOfSupply: { stateName: "Karnataka", stateCode: "29" },
      description: "Kiansh",
      hsnOrSac: "4903",
      amount: "49.00",
      grandTotal: "49.00",
      offerValidTill: EXPIRES,
      paymentRef: "pay_1",
    });
    // The voucher's id is saved on the purchase in the same transaction.
    expect(tx.paidPreview.update).toHaveBeenCalledWith({
      where: { id: "pp1" },
      data: { receiptDocumentId: "doc1" },
    });
  });

  it("bills a buyer without delivery details under the account name", async () => {
    tx.paidPreview.findUniqueOrThrow.mockResolvedValue(
      previewRow({
        orderSession: { ...session, shippingName: null, shippingPhone: null },
      })
    );
    tx.user.findUnique.mockResolvedValue({ name: "Account Holder" });
    await issueReceiptVoucherInTx(tx as never, receiptArgs);
    const p = mocks.issue.mock.calls[0]![1];
    expect(p.pdf.customer).toMatchObject({
      name: "Account Holder",
      contact: "",
    });
  });

  it("gives the second payment of a purchase bought again its own voucher, with no purchase id", async () => {
    tx.paidPreview.findUniqueOrThrow.mockResolvedValue(previewRow());
    // The first purchase's voucher (another payment) already holds the purchase id.
    tx.billingDocument.findFirst.mockResolvedValue({
      razorpayPaymentId: "pay_first",
    });
    await issueReceiptVoucherInTx(tx as never, receiptArgs);
    const p = mocks.issue.mock.calls[0]![1];
    expect(p.links.paidPreviewId).toBeUndefined();
    expect(p.links.razorpayPaymentId).toBe("pay_1");
    expect(tx.paidPreview.update).toHaveBeenCalledWith({
      where: { id: "pp1" },
      data: { receiptDocumentId: "doc1" },
    });
  });

  it("keeps the purchase id when the voucher found is for this very payment", async () => {
    tx.paidPreview.findUniqueOrThrow.mockResolvedValue(previewRow());
    tx.billingDocument.findFirst.mockResolvedValue({
      razorpayPaymentId: "pay_1",
    });
    await issueReceiptVoucherInTx(tx as never, receiptArgs);
    expect(mocks.issue.mock.calls[0]![1].links.paidPreviewId).toBe("pp1");
  });

  it("reports a voucher that was there already as not created, so it is not sent twice", async () => {
    tx.paidPreview.findUniqueOrThrow.mockResolvedValue(previewRow());
    mocks.issue.mockResolvedValue({ document: { id: "doc0" }, created: false });
    expect(await issueReceiptVoucherInTx(tx as never, receiptArgs)).toEqual({
      id: "doc0",
      created: false,
    });
  });
});

describe("issueTaxInvoiceInTx", () => {
  const receipt = (stateCode: string, stateName: string) => ({
    id: "rv1",
    serial: "RV-26-27-00001",
    issueDate: PAID_AT,
    customerName: "Asha Sharma",
    contact: "9876543210",
    stateName,
    stateCode,
    razorpayPaymentId: "pay_1",
  });
  const invoiceRow = (changes: Record<string, unknown> = {}) => ({
    fee: new Prisma.Decimal(49),
    expiresAt: EXPIRES,
    orderSessionId: "0123456789abcdef",
    snapSacCode: "998391",
    snapGstRateBps: 1800,
    receiptDocumentId: "rv1",
    orderSession: session,
    ...changes,
  });

  it("does nothing for a purchase with no voucher, whatever the switch says", async () => {
    tx.paidPreview.findUniqueOrThrow.mockResolvedValue(
      invoiceRow({ receiptDocumentId: null })
    );
    for (const on of [true, false]) {
      mocks.flag.mockResolvedValue(on);
      expect(
        await issueTaxInvoiceInTx(tx as never, { paidPreviewId: "pp1" })
      ).toBeNull();
    }
    expect(mocks.issue).not.toHaveBeenCalled();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it("with the switch turned off, still makes the invoice of a purchase that has a voucher", async () => {
    mocks.flag.mockResolvedValue(false);
    tx.paidPreview.findUniqueOrThrow.mockResolvedValue(invoiceRow());
    tx.billingDocument.findUnique.mockResolvedValue(receipt("29", "Karnataka"));
    expect(
      await issueTaxInvoiceInTx(tx as never, { paidPreviewId: "pp1" })
    ).toEqual({ id: "doc1", created: true });
    expect(mocks.issue.mock.calls[0]![1].links.linkedDocumentId).toBe("rv1");
  });

  it("locks the voucher row before it looks for a Refund Voucher, as a Refund Voucher does", async () => {
    const order: string[] = [];
    tx.$queryRaw.mockImplementation(async () => {
      order.push("lock");
      return [];
    });
    tx.paidPreview.findUniqueOrThrow.mockResolvedValue(invoiceRow());
    tx.billingDocument.findUnique.mockResolvedValue(receipt("29", "Karnataka"));
    tx.billingDocument.findFirst.mockImplementation(async () => {
      order.push("look");
      return null;
    });
    await issueTaxInvoiceInTx(tx as never, { paidPreviewId: "pp1" });
    expect(order).toEqual(["lock", "look"]);
    const sql = (tx.$queryRaw.mock.calls[0]![0] as TemplateStringsArray).join("?");
    expect(sql).toContain('FROM "billing_documents"');
    expect(sql).toContain("FOR UPDATE");
    expect(tx.$queryRaw.mock.calls[0]![1]).toBe("rv1");
  });

  it("splits 49.00 into CGST and SGST in Uttar Pradesh", async () => {
    tx.paidPreview.findUniqueOrThrow.mockResolvedValue(invoiceRow());
    tx.billingDocument.findUnique.mockResolvedValue(
      receipt("09", "Uttar Pradesh")
    );

    expect(
      await issueTaxInvoiceInTx(tx as never, { paidPreviewId: "pp1" })
    ).toEqual({
      id: "doc1",
      created: true,
    });

    const p = mocks.issue.mock.calls[0]![1];
    expect(p.amounts).toEqual({
      basePrice: "41.53",
      taxableValue: "41.53",
      cgst: "3.74",
      sgst: "3.74",
      igst: "0.00",
      roundOff: "-0.01",
      grandTotal: "49.00",
    });
    // The PDF hides the tax that does not apply.
    expect(p.pdf).toMatchObject({
      taxableValue: "41.53",
      cgst: "3.74",
      sgst: "3.74",
      roundOff: "-0.01",
    });
    expect(p.pdf.igst).toBeUndefined();
  });

  it("charges IGST in every other state", async () => {
    tx.paidPreview.findUniqueOrThrow.mockResolvedValue(invoiceRow());
    tx.billingDocument.findUnique.mockResolvedValue(receipt("29", "Karnataka"));

    await issueTaxInvoiceInTx(tx as never, { paidPreviewId: "pp1" });

    const p = mocks.issue.mock.calls[0]![1];
    expect(p.amounts).toMatchObject({
      taxableValue: "41.53",
      cgst: "0.00",
      sgst: "0.00",
      igst: "7.48",
      roundOff: "-0.01",
    });
    expect(p.pdf.cgst).toBeUndefined();
    expect(p.pdf.sgst).toBeUndefined();
    expect(p.pdf.igst).toBe("7.48");
  });

  it("dates the invoice on the day the offer ended and refers to the voucher", async () => {
    tx.paidPreview.findUniqueOrThrow.mockResolvedValue(invoiceRow());
    tx.billingDocument.findUnique.mockResolvedValue(receipt("29", "Karnataka"));

    await issueTaxInvoiceInTx(tx as never, { paidPreviewId: "pp1" });

    const p = mocks.issue.mock.calls[0]![1];
    expect(p.issueDate).toEqual(EXPIRES);
    expect(p.links).toMatchObject({
      paidPreviewId: "pp1",
      linkedDocumentId: "rv1",
      razorpayPaymentId: "pay_1",
    });
    expect(p.pdf).toMatchObject({
      description: "Little Book of Profession",
      hsnOrSac: "998391",
      advanceRefSerial: "RV-26-27-00001",
      advanceDate: PAID_AT,
      grandTotal: "49.00",
    });
  });

  it("makes no invoice for a fee the team already refunded with a Refund Voucher", async () => {
    tx.paidPreview.findUniqueOrThrow.mockResolvedValue(invoiceRow());
    tx.billingDocument.findUnique.mockResolvedValue(receipt("29", "Karnataka"));
    tx.billingDocument.findFirst.mockResolvedValue({
      serial: "RFV-26-27-00001",
    });
    expect(
      await issueTaxInvoiceInTx(tx as never, { paidPreviewId: "pp1" })
    ).toEqual({ skipped: "refund_voucher", refundSerial: "RFV-26-27-00001" });
    expect(mocks.issue).not.toHaveBeenCalled();
    expect(tx.billingDocument.findFirst).toHaveBeenCalledWith({
      where: { docType: "RFV", linkedDocumentId: "rv1", status: "ISSUED" },
      select: { serial: true },
    });
  });

  it("uses the code saved on the purchase and falls back to the owner's constant", async () => {
    tx.paidPreview.findUniqueOrThrow.mockResolvedValue(
      invoiceRow({ snapSacCode: null, snapGstRateBps: null })
    );
    tx.billingDocument.findUnique.mockResolvedValue(receipt("29", "Karnataka"));
    await issueTaxInvoiceInTx(tx as never, { paidPreviewId: "pp1" });
    expect(mocks.issue.mock.calls[0]![1].pdf.hsnOrSac).toBe("998391");
    expect(mocks.issue.mock.calls[0]![1].amounts.igst).toBe("7.48");
  });
});
