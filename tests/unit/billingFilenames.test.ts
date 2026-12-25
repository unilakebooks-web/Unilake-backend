// File names of the GST billing PDFs, including the approved examples.
import { describe, it, expect } from "vitest";
import {
  buildBillingFilename,
  buildCreditNoteFilename,
  cleanNamePart,
  type BillingFilenameInput,
} from "../../src/services/billing/filenames.js";

const base: BillingFilenameInput = {
  docType: "BOS",
  serial: "BOS-26-27-00001",
  childName: "Kiansh",
  coverType: "SOFTCOVER",
  bookTitles: ["Little Book of Profession"],
  sessionString: "[Session String]",
};

describe("buildBillingFilename: the approved examples", () => {
  it("Bill of Supply, softcover", () => {
    expect(buildBillingFilename(base)).toBe(
      "BOS-26-27-00001_Kiansh_Softcover_Little Book of Profession_[Session String].pdf"
    );
  });

  it("Bill of Supply, hardcover", () => {
    expect(buildBillingFilename({ ...base, coverType: "HARDCOVER" })).toBe(
      "BOS-26-27-00001_Kiansh_Hardcover_Little Book of Profession_[Session String].pdf"
    );
  });

  it("Receipt Voucher, Tax Invoice and Refund Voucher leave the cover type out", () => {
    expect(
      buildBillingFilename({ ...base, docType: "RV", serial: "RV-26-27-00001" })
    ).toBe(
      "RV-26-27-00001_Kiansh_Little Book of Profession_[Session String].pdf"
    );
    expect(
      buildBillingFilename({
        ...base,
        docType: "INV",
        serial: "INV-26-27-00001",
        coverType: "HARDCOVER",
      })
    ).toBe(
      "INV-26-27-00001_Kiansh_Little Book of Profession_[Session String].pdf"
    );
    expect(
      buildBillingFilename({
        ...base,
        docType: "RFV",
        serial: "RFV-26-27-00001",
      })
    ).toBe(
      "RFV-26-27-00001_Kiansh_Little Book of Profession_[Session String].pdf"
    );
  });

  it("Credit Note mirrors the refunded Bill of Supply, only the serial changes", () => {
    const bos = buildBillingFilename(base);
    expect(buildCreditNoteFilename("CN-26-27-00001", bos)).toBe(
      "CN-26-27-00001_Kiansh_Softcover_Little Book of Profession_[Session String].pdf"
    );
    const hard = buildBillingFilename({ ...base, coverType: "HARDCOVER" });
    expect(buildCreditNoteFilename("CN-26-27-00007", hard)).toBe(
      "CN-26-27-00007_Kiansh_Hardcover_Little Book of Profession_[Session String].pdf"
    );
  });

  it("a Credit Note built as a BOS-shaped name matches building it directly", () => {
    // CN carries the cover type too, so building a CN name from the same inputs gives the same text.
    expect(
      buildBillingFilename({ ...base, docType: "CN", serial: "CN-26-27-00001" })
    ).toBe(
      buildCreditNoteFilename("CN-26-27-00001", buildBillingFilename(base))
    );
  });
});

describe("buildBillingFilename: safety", () => {
  it("removes the characters a file name cannot hold and keeps the spaces", () => {
    const name = buildBillingFilename({
      ...base,
      childName: 'A/B\\C:D*E?F"G<H>I|J',
      bookTitles: ['Who: "Am" I?'],
      sessionString: "s\u0000e\u001fs",
    });
    expect(name).toBe("BOS-26-27-00001_ABCDEFGHIJ_Softcover_Who Am I_ses.pdf");
    expect(name.slice(0, -4)).not.toMatch(/[\\/:*?"<>|]/);
  });

  it("strips line breaks, direction marks and zero width characters", () => {
    expect(cleanNamePart("a\nb\r\u202ec\u200bd\u2028e")).toBe("abcde");
  });

  it("collapses runs of spaces and trims dots and spaces at the ends", () => {
    expect(cleanNamePart("  Little   Book .. ")).toBe("Little Book");
  });

  it("always ends in .pdf, with no double underscore when a part is empty", () => {
    for (const childName of [null, undefined, "", "   ", "///"]) {
      const name = buildBillingFilename({ ...base, childName });
      expect(name).toBe(
        "BOS-26-27-00001_Softcover_Little Book of Profession_[Session String].pdf"
      );
      expect(name).not.toContain("__");
      expect(name.endsWith(".pdf")).toBe(true);
    }
    expect(buildBillingFilename({ ...base, sessionString: "" })).toBe(
      "BOS-26-27-00001_Kiansh_Softcover_Little Book of Profession.pdf"
    );
  });

  it("keeps non-Latin names", () => {
    expect(
      buildBillingFilename({
        ...base,
        childName: "आरव",
        bookTitles: ["छोटी किताब"],
      })
    ).toBe("BOS-26-27-00001_आरव_Softcover_छोटी किताब_[Session String].pdf");
  });

  it("keeps the whole name within 200 bytes even for very long or non-Latin names", () => {
    const name = buildBillingFilename({
      ...base,
      childName: "आ".repeat(300),
      bookTitles: ["छोटी किताब ".repeat(100)],
      sessionString: "S".repeat(500),
    });
    expect(Buffer.byteLength(name, "utf8")).toBeLessThanOrEqual(200);
    expect(name.startsWith("BOS-26-27-00001_")).toBe(true);
    expect(name.endsWith(".pdf")).toBe(true);
    expect(name).not.toContain("\ufffd");
  });

  it("shortens the book name first and keeps the session string whole", () => {
    const name = buildBillingFilename({
      ...base,
      bookTitles: ["Long Title ".repeat(60)],
    });
    expect(name.endsWith("_[Session String].pdf")).toBe(true);
    expect(Buffer.byteLength(name, "utf8")).toBeLessThanOrEqual(200);
  });
});

describe("buildBillingFilename: several books", () => {
  it("uses the first book plus _MultiOrder", () => {
    expect(
      buildBillingFilename({
        ...base,
        bookTitles: ["First Book", "Second Book"],
      })
    ).toBe(
      "BOS-26-27-00001_Kiansh_Softcover_First Book_MultiOrder_[Session String].pdf"
    );
  });

  it("keeps _MultiOrder even when the first title is long", () => {
    const name = buildBillingFilename({
      ...base,
      bookTitles: ["T".repeat(400), "B"],
    });
    expect(name).toContain("_MultiOrder_[Session String].pdf");
  });
});

describe("buildBillingFilename: wrong serials are refused", () => {
  it("a serial of another series, or with an underscore, is an error", () => {
    expect(() =>
      buildBillingFilename({ ...base, serial: "RV-26-27-00001" })
    ).toThrow(RangeError);
    expect(() =>
      buildBillingFilename({ ...base, serial: "BOS_26_27_00001" })
    ).toThrow(RangeError);
    expect(() =>
      buildBillingFilename({ ...base, serial: "BOS-26-00001" })
    ).toThrow(RangeError);
  });
});

describe("buildCreditNoteFilename: wrong input is refused", () => {
  it("needs a CN serial and a Bill of Supply name", () => {
    const bos = buildBillingFilename(base);
    expect(() => buildCreditNoteFilename("RV-26-27-00001", bos)).toThrow(
      RangeError
    );
    expect(() =>
      buildCreditNoteFilename("CN-26-27-00001", "RV-26-27-00001_x.pdf")
    ).toThrow(RangeError);
    expect(() =>
      buildCreditNoteFilename("CN-26-27-00001", "BOS-26-27-00001.pdf")
    ).toThrow(RangeError);
  });
});
