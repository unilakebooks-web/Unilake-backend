import { describe, it, expect, vi, beforeEach } from "vitest";

const r2 = vi.hoisted(() => ({
  getObjectInfo: vi.fn(),
  getSignedDownloadUrl: vi.fn(),
}));
vi.mock("../../src/lib/r2.js", () => r2);
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  printPdfLink,
  PRINT_PDF_LINK_SECONDS,
} from "../../src/services/printPdf.service.js";

const KEY = "pdfs/11111111-1111-1111-1111-111111111111.pdf";

beforeEach(() => {
  vi.resetAllMocks();
  r2.getSignedDownloadUrl.mockResolvedValue("https://signed.test/x");
});

describe("printPdfLink", () => {
  it("gives no link and asks storage nothing when there is no PDF or it was deleted", async () => {
    const none = { pdfDownloadUrl: null, pdfDownloadExpiry: null };
    expect(await printPdfLink({ pdfUrl: null, pdfDeletedAt: null })).toEqual(
      none
    );
    expect(
      await printPdfLink({ pdfUrl: KEY, pdfDeletedAt: new Date() })
    ).toEqual(none);
    expect(r2.getObjectInfo).not.toHaveBeenCalled();
    expect(r2.getSignedDownloadUrl).not.toHaveBeenCalled();
  });

  it("signs the private object and says when the link stops working", async () => {
    r2.getObjectInfo.mockResolvedValue({ contentLength: 3 });
    const before = Date.now();
    const link = await printPdfLink({ pdfUrl: KEY, pdfDeletedAt: null });
    expect(link.pdfDownloadUrl).toBe("https://signed.test/x");
    expect(link.pdfDownloadExpiry!.getTime()).toBeGreaterThanOrEqual(
      before + PRINT_PDF_LINK_SECONDS * 1000
    );
    expect(r2.getSignedDownloadUrl).toHaveBeenCalledWith(
      KEY,
      PRINT_PDF_LINK_SECONDS,
      "private"
    );
  });

  it("signs the public object while the file has not been moved", async () => {
    r2.getObjectInfo.mockResolvedValue(null);
    await printPdfLink({ pdfUrl: KEY, pdfDeletedAt: null });
    expect(r2.getSignedDownloadUrl).toHaveBeenCalledWith(
      KEY,
      PRINT_PDF_LINK_SECONDS,
      "public"
    );
  });

  it("still answers when storage cannot be asked, pointing at the private bucket", async () => {
    r2.getObjectInfo.mockRejectedValue(new Error("down"));
    await printPdfLink({ pdfUrl: KEY, pdfDeletedAt: null });
    expect(r2.getSignedDownloadUrl).toHaveBeenCalledWith(
      KEY,
      PRINT_PDF_LINK_SECONDS,
      "private"
    );
  });
});
