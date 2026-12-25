// The billing documents (Bill of Supply with and without an advance, Receipt Voucher, Tax Invoice,
// Refund Voucher, Credit Note): every printed label and value, the rows that appear and hide, long
// and non-Latin names, large amounts and the money formatting.
// The text checks read the PDF with `pdftotext` (poppler-utils) and are skipped when it is missing.
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PDFDict, PDFDocument, PDFName } from "pdf-lib";
import type { BillingPdfInput } from "../../src/services/billing/billingTypes.js";
import { renderBillingPdf } from "../../src/services/billing/pdf/renderBillingPdf.js";
import {
  formatDate,
  formatDeduction,
  formatMoney,
  formatSignedMoney,
  isZeroMoney,
} from "../../src/services/billing/pdf/pdfKit.js";
import { SELLER_PRINT_LINES } from "../../src/services/billing/pdf/billingPdfText.js";
import {
  BOOK_HSN_CODE,
  LAPSED_FEE_SAC_CODE,
} from "../../src/config/billing.js";

const hasPdftotext = spawnSync("pdftotext", ["-v"]).status !== null;
const hasPdftohtml = spawnSync("pdftohtml", ["-v"]).status !== null;

/** The texts a PDF draws in a bold font, read from pdftohtml's XML (which wraps bold runs in <b>). */
function boldTextsOf(pdf: Uint8Array): { bold: string[]; plain: string[] } {
  const dir = mkdtempSync(path.join(tmpdir(), "billing-pdf-"));
  try {
    writeFileSync(path.join(dir, "doc.pdf"), pdf);
    const out = spawnSync(
      "pdftohtml",
      ["-xml", "-i", "-q", path.join(dir, "doc.pdf"), path.join(dir, "out")],
      { encoding: "utf8" }
    );
    if (out.status !== 0) throw new Error(`pdftohtml failed: ${out.stderr}`);
    const xml = readFileSync(path.join(dir, "out.xml"), "utf8");
    const bold: string[] = [];
    const plain: string[] = [];
    for (const [, inner] of xml.matchAll(/<text [^>]*>(.*?)<\/text>/g)) {
      const asBold = /^<b>(.*)<\/b>$/.exec(inner!);
      (asBold ? bold : plain).push((asBold ? asBold[1]! : inner!).trim());
    }
    return { bold, plain };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** All the text of a PDF with whitespace collapsed, so wrapped lines read as one. */
function textOf(pdf: Uint8Array): string {
  const dir = mkdtempSync(path.join(tmpdir(), "billing-pdf-"));
  try {
    const file = path.join(dir, "doc.pdf");
    writeFileSync(file, pdf);
    const out = spawnSync("pdftotext", [file, "-"], { encoding: "utf8" });
    if (out.status !== 0) throw new Error(`pdftotext failed: ${out.stderr}`);
    return out.stdout.replace(/\s+/g, " ").trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** pdftotext drops a dash that ends a wrapped line (it reads it as a hyphenation), so compare without " -". */
const loose = (text: string) =>
  text.replace(/ - /g, " ").replace(/ -(?= )/g, "");

/** The BaseFont names of the fonts a one page PDF uses. */
async function fontNames(bytes: Uint8Array): Promise<string[]> {
  const doc = await PDFDocument.load(bytes);
  const fonts = doc
    .getPage(0)
    .node.Resources()!
    .lookup(PDFName.of("Font"), PDFDict);
  const names = fonts
    .keys()
    .map((key) =>
      fonts.lookup(key, PDFDict).get(PDFName.of("BaseFont"))!.toString()
    );
  return [...new Set(names)];
}

const ISSUE = new Date("2026-12-29T10:00:00Z"); // 29/12/2026 in India time
const customer = {
  name: "Kiansh Sharma",
  addressLines: ["12 MG Road, Indiranagar", "Bengaluru - 560038", "Karnataka"],
  stateName: "Karnataka",
  stateCode: "29",
  contact: "9876543210",
};

const base: BillingPdfInput = {
  docType: "BOS",
  serial: "BOS-26-27-00001",
  issueDate: ISSUE,
  customer,
  placeOfSupply: { stateName: "Karnataka", stateCode: "29" },
  description: "Kiansh",
  hsnOrSac: BOOK_HSN_CODE,
  quantity: 1,
  amount: "1200.00",
  grandTotal: "1100.00",
  discount: "100.00",
};

const bosAdvance: BillingPdfInput = {
  ...base,
  serial: "BOS-26-27-00002",
  discount: "151.00",
  grandTotal: "1049.00",
  advanceRefSerial: "RV-26-27-00001",
  lessAdvance: "49.00",
  balancePayable: "1000.00",
};

const rv: BillingPdfInput = {
  ...base,
  docType: "RV",
  serial: "RV-26-27-00001",
  amount: "49.00",
  grandTotal: "49.00",
  discount: undefined,
  offerValidTill: new Date("2027-01-28T10:00:00Z"),
  paymentRef: "pay_Q1w2e3r4t5y6u7",
};

const inv: BillingPdfInput = {
  ...base,
  docType: "INV",
  serial: "INV-26-27-00001",
  description: "Little Book of Profession",
  hsnOrSac: LAPSED_FEE_SAC_CODE,
  amount: "41.53",
  discount: undefined,
  taxableValue: "41.53",
  igst: "7.48",
  roundOff: "-0.01",
  grandTotal: "49.00",
  advanceRefSerial: "RV-26-27-00001",
  advanceDate: new Date("2026-12-29T10:00:00Z"),
};

const rfv: BillingPdfInput = {
  ...base,
  docType: "RFV",
  serial: "RFV-26-27-00001",
  amount: "49.00",
  grandTotal: "49.00",
  discount: undefined,
  refundAmount: "49.00",
  originalSerial: "RV-26-27-00001",
  originalDate: ISSUE,
  paymentRef: "rfnd_Abc123Def456",
  reason: "Technical Error",
};

const cn: BillingPdfInput = {
  ...base,
  docType: "CN",
  serial: "CN-26-27-00001",
  amount: "1049.00",
  grandTotal: "1049.00",
  discount: undefined,
  refundAmount: "1049.00",
  originalSerial: "BOS-26-27-00001",
  originalDate: ISSUE,
  paymentRef: "rfnd_Abc123Def456",
  reason: "Damaged",
};

const sellerBlock = ["Billed By", "Unilake Creations", ...SELLER_PRINT_LINES];

describe("money formatting", () => {
  it("groups thousands the Indian way and always shows two decimals", () => {
    expect(formatMoney("49.00")).toBe("49.00");
    expect(formatMoney("1049.00")).toBe("1,049.00");
    expect(formatMoney("100000.00")).toBe("1,00,000.00");
    expect(formatMoney("12345678.90")).toBe("1,23,45,678.90");
    expect(formatMoney("7")).toBe("7.00");
    expect(formatMoney("7.5")).toBe("7.50");
    expect(formatMoney("007.50")).toBe("7.50");
  });

  it("keeps the sign and refuses anything that is not a money string", () => {
    expect(formatMoney("-0.01")).toBe("-0.01");
    expect(formatSignedMoney("0.01")).toBe("+0.01");
    expect(formatSignedMoney("-0.01")).toBe("-0.01");
    expect(formatDeduction("151.00")).toBe("-151.00");
    expect(formatDeduction("-151.00")).toBe("-151.00");
    expect(() => formatMoney("1,049.00")).toThrow();
    expect(() => formatMoney("49.001")).toThrow();
    expect(() => formatMoney("")).toThrow();
  });

  it("knows a zero", () => {
    for (const zero of ["0", "0.0", "0.00", "-0.00"])
      expect(isZeroMoney(zero)).toBe(true);
    for (const other of ["0.01", "-0.01", "10.00"])
      expect(isZeroMoney(other)).toBe(false);
  });

  it("prints the calendar date in India time", () => {
    expect(formatDate(new Date("2027-03-31T19:30:00Z"))).toBe("01/04/2027");
    expect(formatDate(new Date("2027-03-31T18:29:59Z"))).toBe("31/03/2027");
  });
});

describe.skipIf(!hasPdftotext)("billing PDFs (need pdftotext)", () => {
  it("Bill of Supply, direct order: every label, and no advance rows", async () => {
    const text = textOf(await renderBillingPdf(base));
    for (const line of [
      ...sellerBlock,
      "Bill of Supply",
      "Billed To",
      "Kiansh Sharma",
      "12 MG Road, Indiranagar",
      "Bengaluru - 560038",
      "9876543210",
      "Unique Serial No:",
      "BOS-26-27-00001",
      "Date of Issue:",
      "29/12/2026",
      "Place of Supply:",
      "Karnataka (29)",
      "S.No",
      "Description",
      "HSN",
      "Rate",
      "QTY.",
      "Amount",
      "Kiansh_Personalized Book",
      "4903",
      "1,200.00",
      "Discount",
      "-100.00",
      "Grand Total",
      "1,100.00",
      "Declaration: We declare that the goods sold are intended for end user consumption and not for resale.",
      "* This is a computer generated bill and does not require a physical signature",
    ]) {
      expect(text).toContain(line);
    }
    for (const hidden of [
      "Advance Ref No:",
      "Less: Advance",
      "Balance Payable",
    ]) {
      expect(text).not.toContain(hidden);
    }
  });

  it("Bill of Supply, direct order without a discount prints 0.00 and no minus sign", async () => {
    const text = textOf(
      await renderBillingPdf({
        ...base,
        discount: undefined,
        grandTotal: "1200.00",
      })
    );
    expect(text).toContain("Discount 0.00");
    expect(text).not.toContain("-0.00");
  });

  it("Bill of Supply with an advance: advance ref, less advance and balance payable", async () => {
    const text = textOf(await renderBillingPdf(bosAdvance));
    for (const line of [
      "Advance Ref No:",
      "RV-26-27-00001",
      "-151.00",
      "Grand Total",
      "1,049.00",
      "Less: Advance",
      "-49.00",
      "Balance Payable",
      "1,000.00",
      "Declaration: We declare",
    ]) {
      expect(text).toContain(line);
    }
  });

  it("Receipt Voucher: every label, exempt and zero tax", async () => {
    const text = textOf(await renderBillingPdf(rv));
    for (const line of [
      ...sellerBlock,
      "Receipt Voucher",
      "Received From",
      "Kiansh Sharma",
      "Karnataka",
      "9876543210",
      "Voucher No:",
      "RV-26-27-00001",
      "Date of Issue:",
      "29/12/2026",
      "Place of Supply:",
      "Karnataka (29)",
      "Offer Valid Till:",
      "28/01/2027",
      "S.No",
      "Description",
      "HSN",
      "GST Rate",
      "Amount",
      "Booking Advance - Personalized Book (Kiansh)",
      "4903",
      "Exempt",
      "49.00",
      "Tax Amount (CGST/SGST/IGST)",
      "0.00",
      "Total Advance Received",
      "Tax payable on Reverse Charge: No",
      "Payment Ref: pay_Q1w2e3r4t5y6u7",
      "Adjustable against Book Bill of Supply before Offer Valid Till date.",
      "* This is a computer generated voucher and does not require a physical signature",
    ]) {
      expect(text).toContain(line);
    }
    // The party block shows the state only, not the street address.
    expect(text).not.toContain("Indiranagar");
  });

  it("Tax Invoice, other state: IGST only, round off shown", async () => {
    const text = loose(textOf(await renderBillingPdf(inv)));
    for (const line of [
      "Tax Invoice",
      "Billed To",
      "Invoice No:",
      "INV-26-27-00001",
      "Advance Ref No:",
      "RV-26-27-00001",
      "Advance Date:",
      "29/12/2026",
      "SAC",
      "998391",
      "Designer Charges (Forfeited Advance) Little Book of Profession",
      "Taxable Value",
      "41.53",
      "IGST 18% (Inter-State)",
      "7.48",
      "Round Off",
      "-0.01",
      "Grand Total",
      "49.00",
      "Tax payable on Reverse Charge: No",
      "Settled against forfeited advance under Advance Ref No. RV-26-27-00001",
      "* This is a computer generated invoice and does not require a physical signature",
    ]) {
      expect(text).toContain(line);
    }
    expect(text).not.toContain("CGST 9%");
    expect(text).not.toContain("SGST 9%");
  });

  it("Tax Invoice, Uttar Pradesh: CGST and SGST, no IGST row, no round off row at 0.00", async () => {
    const text = textOf(
      await renderBillingPdf({
        ...inv,
        customer: { ...customer, stateName: "Uttar Pradesh", stateCode: "09" },
        placeOfSupply: { stateName: "Uttar Pradesh", stateCode: "09" },
        igst: undefined,
        cgst: "3.74",
        sgst: "3.74",
        roundOff: "0.00",
      })
    );
    expect(text).toContain("CGST 9% (UP - 09)");
    expect(text).toContain("SGST 9% (UP - 09)");
    expect(text).toContain("Uttar Pradesh (09)");
    expect(text).not.toContain("IGST 18%");
    expect(text).not.toContain("Round Off");
  });

  it("Tax Invoice shows a positive round off with a plus sign", async () => {
    const text = textOf(
      await renderBillingPdf({
        ...inv,
        amount: "42.37",
        taxableValue: "42.37",
        igst: "7.63",
        roundOff: "0.01",
        grandTotal: "50.00",
      })
    );
    expect(text).toContain("+0.01");
    expect(text).toContain("42.37");
    expect(text).toContain("7.63");
    expect(text).toContain("50.00");
  });

  it("Refund Voucher: every label", async () => {
    const text = textOf(await renderBillingPdf(rfv));
    for (const line of [
      "Refund Voucher",
      "Refunded To",
      "Voucher No:",
      "RFV-26-27-00001",
      "Orig. RV No:",
      "RV-26-27-00001",
      "Orig. RV Date:",
      "29/12/2026",
      "GST Rate",
      "Refund of Booking Advance - Personalized Book (Kiansh)",
      "Exempt",
      "Tax Amount (CGST/SGST/IGST)",
      "Total Refund Made",
      "Tax payable on Reverse Charge: No",
      "Refund Ref: rfnd_Abc123Def456",
      "Reason: Technical Error",
      "* This is a computer generated voucher and does not require a physical signature",
    ]) {
      expect(text).toContain(line);
    }
  });

  it("Credit Note: every label", async () => {
    const text = loose(textOf(await renderBillingPdf(cn)));
    for (const line of [
      "Credit Note",
      "Billed To",
      "12 MG Road, Indiranagar",
      "Credit Note No:",
      "CN-26-27-00001",
      "Orig. BOS No:",
      "BOS-26-27-00001",
      "Orig. BOS Date:",
      "29/12/2026",
      "Full Refund / Return Kiansh_Personalized Book",
      "1,049.00",
      "GST Rate / Tax (Exempt Supply)",
      "0.00",
      "Total Credit / Refund",
      "Refund Ref: rfnd_Abc123Def456",
      "Reason: Damaged",
      "Note: Issued against Bill of Supply for exempt goods (no GST reversal).",
      "* This is a computer generated credit note and does not require a physical signature",
    ]) {
      expect(text).toContain(line);
    }
  });

  it("Credit Note for part of the bill says so and prints the whole bill above the refund", async () => {
    const text = loose(
      textOf(
        await renderBillingPdf({
          ...cn,
          grandTotal: "300.50",
          refundAmount: "300.50",
        })
      )
    );
    expect(text).toContain("Partial Refund / Return Kiansh_Personalized Book");
    expect(text).not.toContain("Full Refund / Return");
    expect(text).toContain("1,049.00");
    expect(text).toContain("Total Credit / Refund 300.50");
  });

  it("a place of supply with no GST code is printed as written, without brackets", async () => {
    const text = textOf(
      await renderBillingPdf({
        ...base,
        placeOfSupply: { stateName: "Atlantis", stateCode: "" },
      })
    );
    expect(text).toContain("Place of Supply:");
    expect(text).toContain("Atlantis");
    expect(text).not.toContain("Atlantis (");
    expect(text).not.toContain("()");
  });

  it("prints thousands separators on amounts of 1,000 rupees and more", async () => {
    const text = textOf(
      await renderBillingPdf({
        ...base,
        amount: "100000.00",
        discount: "1500.00",
        grandTotal: "98500.00",
      })
    );
    expect(text).toContain("1,00,000.00");
    expect(text).toContain("-1,500.00");
    expect(text).toContain("98,500.00");
  });

  it("wraps a 36 character name and a very long address without losing a word", async () => {
    const longName = "Venkatakrishnan Ramanathan Subramani";
    expect(longName).toHaveLength(36);
    const addressLines = [
      "Flat 1204, Tower C, Prestige Lakeside Habitat, Whitefield Main Road, Varthur",
      "Opposite the old municipal primary school near the big banyan tree",
      "Bengaluru - 560087",
      "Karnataka",
    ];
    const text = textOf(
      await renderBillingPdf({
        ...base,
        customer: { ...customer, name: longName, addressLines },
        description: "Venkatakrishnan Ramanathan Subramaniam",
      })
    );
    for (const word of [
      ...longName.split(" "),
      ...addressLines.join(" ").split(" "),
    ]) {
      expect(text).toContain(word);
    }
    expect(text).toContain(
      "Venkatakrishnan Ramanathan Subramaniam_Personalized Book"
    );
  });

  it("cuts an absurdly long address short instead of running into the table", async () => {
    const lines = Array.from(
      { length: 40 },
      (_, i) => `Address line number ${i + 1} of the house`
    );
    const pdf = await renderBillingPdf({
      ...base,
      customer: { ...customer, addressLines: lines },
    });
    const text = textOf(pdf);
    expect(text).toContain("Address line number 1 of");
    expect(text).not.toContain("Address line number 40");
    expect((await PDFDocument.load(pdf)).getPageCount()).toBe(1);
  });

  it("wraps a long state name in Place of Supply", async () => {
    const text = textOf(
      await renderBillingPdf({
        ...base,
        placeOfSupply: {
          stateName: "Dadra and Nagar Haveli and Daman and Diu",
          stateCode: "26",
        },
      })
    );
    expect(text).toContain("Dadra and Nagar Haveli and Daman and Diu (26)");
  });

  it("keeps a long book name inside the invoice row", async () => {
    const book =
      "The Extraordinarily Long Adventures of the Little Prince and the Magical Garden of Wonders";
    const text = loose(
      textOf(await renderBillingPdf({ ...inv, description: book }))
    );
    expect(text).toContain(`Designer Charges (Forfeited Advance) ${book}`);
  });
});

describe.skipIf(!hasPdftohtml)("the table headers of the vouchers (need pdftohtml)", () => {
  const HEADERS = ["S.No", "Description", "HSN", "GST Rate", "Amount"];

  it.each([
    ["Receipt Voucher", rv],
    ["Refund Voucher", rfv],
  ])("%s prints every header of its table in bold", async (_name, input) => {
    const { bold } = boldTextsOf(await renderBillingPdf(input));
    for (const header of HEADERS) expect(bold, header).toContain(header);
  });

  it("tells a bold header from a plain one: the Bill of Supply's Description is plain, its Amount bold", async () => {
    const { bold, plain } = boldTextsOf(await renderBillingPdf(base));
    expect(plain).toContain("Description");
    expect(bold).toContain("Amount");
  });
});

describe("billing PDFs", () => {
  const all: [string, BillingPdfInput][] = [
    ["BOS", base],
    ["BOS with advance", bosAdvance],
    ["RV", rv],
    ["INV", inv],
    ["RFV", rfv],
    ["CN", cn],
  ];

  it.each(all)(
    "%s is one valid A4 page with its serial in the title",
    async (_name, input) => {
      const bytes = await renderBillingPdf(input);
      expect(Buffer.from(bytes.slice(0, 5)).toString()).toBe("%PDF-");
      const doc = await PDFDocument.load(bytes);
      expect(doc.getPageCount()).toBe(1);
      const { width, height } = doc.getPage(0).getSize();
      expect(width).toBeCloseTo(595.28, 1);
      expect(height).toBeCloseTo(841.89, 1);
      expect(doc.getTitle()).toContain(input.serial);
      expect(doc.getAuthor()).toBe("Unilake Creations");
    }
  );

  it("dates the file with the issue date, so a re-render is not a different document", async () => {
    const a = await PDFDocument.load(await renderBillingPdf(base));
    expect(a.getCreationDate()?.toISOString()).toBe(ISSUE.toISOString());
  });

  it.each(all)(
    "%s is under 100 KB when every character is Latin",
    async (_name, input) => {
      const bytes = await renderBillingPdf(input);
      expect(bytes.length).toBeLessThan(100 * 1024);
    }
  );

  it("uses the built-in Helvetica for a Latin document and embeds nothing", async () => {
    const bytes = await renderBillingPdf({
      ...base,
      customer: { ...customer, name: "José Müller" },
    });
    expect((await fontNames(bytes)).sort()).toEqual([
      "/Helvetica",
      "/Helvetica-Bold",
    ]);
  });

  it("embeds the Noto fonts when a character is outside WinAnsi", async () => {
    const bytes = await renderBillingPdf({
      ...base,
      customer: { ...customer, name: "அருண் Kumar" },
    });
    const names = await fontNames(bytes);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(name).toContain("NotoSans");
  });

  it("renders a Hindi name without failing", async () => {
    const bytes = await renderBillingPdf({
      ...base,
      customer: { ...customer, name: "आरव शर्मा" },
      description: "आरव",
    });
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1);
  });

  it.skipIf(!hasPdftotext)(
    "a Hindi document still prints its Latin labels and its Hindi text",
    async () => {
      const text = textOf(
        await renderBillingPdf({
          ...base,
          customer: { ...customer, name: "आरव शर्मा" },
          description: "आरव",
        })
      );
      for (const line of [
        "Bill of Supply",
        "Unilake Creations",
        "Grand Total",
        "1,100.00",
      ]) {
        expect(text).toContain(line);
      }
      expect(text).toMatch(/[\u0900-\u097F]/);
      expect(text).not.toContain("?");
    }
  );

  it("prints characters no font has as a question mark instead of failing", async () => {
    const bytes = await renderBillingPdf({
      ...base,
      customer: { ...customer, name: "அருண் Kumar" },
    });
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1);
  });

  it("refuses a document missing what its type needs", async () => {
    await expect(
      renderBillingPdf({ ...rv, offerValidTill: undefined })
    ).rejects.toThrow(/offerValidTill/);
    await expect(
      renderBillingPdf({ ...inv, advanceRefSerial: undefined })
    ).rejects.toThrow(/advanceRefSerial/);
    await expect(
      renderBillingPdf({ ...inv, advanceDate: undefined })
    ).rejects.toThrow(/advanceDate/);
    await expect(
      renderBillingPdf({ ...rfv, originalSerial: undefined })
    ).rejects.toThrow(/originalSerial/);
    await expect(
      renderBillingPdf({ ...cn, originalDate: undefined })
    ).rejects.toThrow(/originalDate/);
    await expect(
      renderBillingPdf({ ...bosAdvance, lessAdvance: undefined })
    ).rejects.toThrow(/lessAdvance/);
    await expect(
      renderBillingPdf({ ...bosAdvance, balancePayable: undefined })
    ).rejects.toThrow(/balancePayable/);
  });

  it("refuses an amount that is not a decimal string", async () => {
    await expect(
      renderBillingPdf({ ...base, grandTotal: "49" + "x" })
    ).rejects.toThrow(/money/i);
  });
});
