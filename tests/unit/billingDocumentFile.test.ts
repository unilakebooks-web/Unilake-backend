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

import { loadBillingPdf } from "../../src/services/billing/billingDocumentFile.service.js";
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
