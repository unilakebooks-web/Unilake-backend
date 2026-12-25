// Downloading a billing document: a file counts as stored only when its checksum is on the row, and one that is
// still being drawn is drawn again for the download from the content frozen when it was issued.
import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({ download: vi.fn(), render: vi.fn() }));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: {} }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/lib/r2.js", () => ({ downloadFileToBuffer: mocks.download }));
vi.mock("../../src/services/billing/pdf/renderBillingPdf.js", () => ({
  renderBillingPdf: mocks.render,
}));

import {
  buildPdfInputFromRow,
  loadBillingPdf,
} from "../../src/services/billing/billingDocumentFile.service.js";
import { ConflictError } from "../../src/utils/errors.js";

const ISSUED = new Date("2026-12-29T10:00:00Z");
const row = (changes: Record<string, unknown> = {}) =>
  ({
    id: "d1",
    docType: "RV",
    serial: "RV-26-27-00001",
    pdfFilename: "RV-26-27-00001_Kid.pdf",
    pdfKey: null,
    pdfSha256: null,
    pdfInput: {
      docType: "RV",
      serial: "RV-26-27-00001",
      issueDate: ISSUED.toISOString(),
      offerValidTill: "2027-01-28T18:29:59.999Z",
    },
    ...changes,
  }) as never;

beforeEach(() => {
  vi.resetAllMocks();
  mocks.render.mockResolvedValue(new Uint8Array([37, 80, 68, 70]));
});

describe("loadBillingPdf", () => {
  it("reads a stored file back and never draws it again", async () => {
    mocks.download.mockResolvedValue(Buffer.from("stored"));
    const out = await loadBillingPdf(
      row({ pdfKey: "billing/26-27/RV/RV-26-27-00001.pdf", pdfSha256: "abc" })
    );
    expect(out.source).toBe("stored");
    expect(mocks.render).not.toHaveBeenCalled();
  });

  it("draws a document whose key is only claimed from its frozen content, instead of answering 409", async () => {
    const out = await loadBillingPdf(
      row({ pdfKey: "billing/26-27/RV/RV-26-27-00001.pdf#claimed:1790000000000" })
    );
    expect(out.source).toBe("rendered");
    expect(mocks.download).not.toHaveBeenCalled();
    const input = mocks.render.mock.calls[0]![0];
    // The dates of the frozen content are dates again, and nothing came from the live order.
    expect(input.issueDate).toEqual(ISSUED);
    expect(input.offerValidTill).toEqual(new Date("2027-01-28T18:29:59.999Z"));
  });

  it("draws a document with no key from its frozen content too", async () => {
    const out = await loadBillingPdf(row());
    expect(out).toMatchObject({
      source: "rendered",
      fileName: "RV-26-27-00001_Kid.pdf",
    });
  });

  it("still refuses a stored file that cannot be read: a frozen document is never redrawn in its place", async () => {
    mocks.download.mockRejectedValue(new Error("gone"));
    await expect(
      loadBillingPdf(row({ pdfKey: "k", pdfSha256: "abc" }))
    ).rejects.toBeInstanceOf(ConflictError);
    expect(mocks.render).not.toHaveBeenCalled();
  });
});

describe("a Bill of Supply with no frozen content and no link to its voucher", () => {
  const decimal = (value: string) => ({
    gt: (other: number) => Number(value) > other,
    toFixed: (digits: number) => Number(value).toFixed(digits),
  });
  const legacy = {
    id: "d9",
    docType: "BOS",
    serial: "BOS-26-27-00009",
    orderId: null,
    paidPreviewId: "pp1",
    linkedDocument: null,
    customerName: "Asha",
    contact: "9876543210",
    stateName: "Karnataka",
    stateCode: "29",
    hsnSac: "4903",
    issueDate: ISSUED,
    grandTotal: decimal("1049"),
    basePrice: decimal("1200"),
    discount: decimal("151"),
    advanceAdjusted: decimal("49"),
    balancePaid: decimal("1000"),
  } as never;

  it("cites the voucher the purchase has now, which is the second one after a fee was bought again", async () => {
    const db = {
      order: { findUnique: vi.fn() },
      paidPreview: {
        findUnique: vi.fn().mockResolvedValue({
          expiresAt: new Date("2027-01-28T18:29:59.999Z"),
          receiptDocumentId: "rv2",
          orderSession: { childName: "Kiansh", comic: { title: "Book" } },
        }),
      },
      billingDocument: {
        findFirst: vi.fn().mockResolvedValue({
          serial: "RV-26-27-00002",
          issueDate: ISSUED,
        }),
      },
    };
    const input = await buildPdfInputFromRow(legacy, db as never);
    expect(db.billingDocument.findFirst).toHaveBeenCalledWith({
      where: { docType: "RV", id: "rv2" },
    });
    expect(input.advanceRefSerial).toBe("RV-26-27-00002");
  });

  it("falls back to the voucher of the purchase id when the purchase names none", async () => {
    const db = {
      order: { findUnique: vi.fn() },
      paidPreview: {
        findUnique: vi.fn().mockResolvedValue({
          expiresAt: new Date("2027-01-28T18:29:59.999Z"),
          receiptDocumentId: null,
          orderSession: { childName: "Kiansh", comic: { title: "Book" } },
        }),
      },
      billingDocument: {
        findFirst: vi.fn().mockResolvedValue({
          serial: "RV-26-27-00001",
          issueDate: ISSUED,
        }),
      },
    };
    const input = await buildPdfInputFromRow(legacy, db as never);
    expect(db.billingDocument.findFirst).toHaveBeenCalledWith({
      where: { docType: "RV", paidPreviewId: "pp1" },
    });
    expect(input.advanceRefSerial).toBe("RV-26-27-00001");
  });
});
