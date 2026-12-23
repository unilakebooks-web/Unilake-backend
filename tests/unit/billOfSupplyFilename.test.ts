// The Bill of Supply download name: the bill number, then the same name the order's print PDF
// downloads with. Unicode and very long names, missing parts, and a header that stays safe.
import { describe, it, expect } from "vitest";
import {
  buildAttachmentContentDisposition,
  buildBillOfSupplyDownloadFilename,
  buildPdfDownloadFilename,
} from "../../src/utils/pdfFilename.js";

const ORDER_ID = "3f6a1c2e-9b7d-4c1a-8e55-0a1b2c3d4e5f";
const base = {
  billNumber: "BOS-26-00001",
  childName: "Aarav",
  coverType: "HARDCOVER" as const,
  comicTitle: "The Magic Treehouse",
  orderId: ORDER_ID,
};

describe("buildBillOfSupplyDownloadFilename", () => {
  it("is the bill number, an underscore, then the book PDF name", () => {
    const name = buildBillOfSupplyDownloadFilename(base);
    expect(name).toBe("BOS-26-00001_Aarav_Hardcover_The_Magic_Treehouse_3f6a1c2e.pdf");
    expect(name).toBe(`BOS-26-00001_${buildPdfDownloadFilename(base)}`);
  });

  it("uses the softcover label", () => {
    expect(buildBillOfSupplyDownloadFilename({ ...base, coverType: "SOFTCOVER" })).toBe(
      "BOS-26-00001_Aarav_Softcover_The_Magic_Treehouse_3f6a1c2e.pdf"
    );
  });

  it("keeps a unicode child name and strips forbidden characters", () => {
    const name = buildBillOfSupplyDownloadFilename({
      ...base,
      childName: "आरव / Aarav",
      comicTitle: 'Who: "Am" I?',
    });
    expect(name).toBe("BOS-26-00001_आरव_Aarav_Hardcover_Who_Am_I_3f6a1c2e.pdf");
  });

  it("leaves out a missing or empty child name without a double underscore", () => {
    for (const childName of [null, "", "   "]) {
      const name = buildBillOfSupplyDownloadFilename({ ...base, childName });
      expect(name).toBe("BOS-26-00001_Hardcover_The_Magic_Treehouse_3f6a1c2e.pdf");
      expect(name).not.toContain("__");
    }
  });

  it("still names the file when the title is only forbidden characters", () => {
    expect(buildBillOfSupplyDownloadFilename({ ...base, comicTitle: '<>:"/\\|?*' })).toBe(
      "BOS-26-00001_Aarav_Hardcover_3f6a1c2e.pdf"
    );
  });

  it("caps very long names and keeps the bill number and the serial", () => {
    const name = buildBillOfSupplyDownloadFilename({
      ...base,
      childName: "A".repeat(300),
      comicTitle: "Long Title ".repeat(60),
    });
    expect(name.startsWith("BOS-26-00001_")).toBe(true);
    expect(name.endsWith("_3f6a1c2e.pdf")).toBe(true);
    expect(name.length).toBeLessThanOrEqual(13 + 140 + 13);
  });

  it("does not cut a character outside the basic plane in half", () => {
    const name = buildBillOfSupplyDownloadFilename({
      ...base,
      childName: "\u{1F600}".repeat(200),
    });
    expect(name).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("never changes the bill number", () => {
    expect(buildBillOfSupplyDownloadFilename({ ...base, billNumber: "BOS-27-12345" })).toMatch(
      /^BOS-27-12345_/
    );
  });

  it("gives a header with an ASCII fallback and the full name in filename*", () => {
    const name = buildBillOfSupplyDownloadFilename({ ...base, childName: "आरव" });
    const header = buildAttachmentContentDisposition(name);
    expect(header).toMatch(/^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''/);
    expect(header).toContain('filename="BOS-26-00001_Hardcover_The_Magic_Treehouse_3f6a1c2e.pdf"');
    expect(header).toContain(encodeURIComponent("आरव"));
    expect(header).not.toMatch(/[^\x20-\x7e]/);
  });
});
