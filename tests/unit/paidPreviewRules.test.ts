// The money, page and picture rules of the paid preview.
import { describe, it, expect, vi } from "vitest";
import { Prisma } from "../../src/generated/prisma/client.js";

vi.mock("../../src/lib/prisma.js", () => ({ prisma: {} }));

import {
  applyPreviewCredit,
  bookIsPaid,
  declaredValue,
  fillPlaceholders,
  hidesPage,
  pickPreviewPages,
  splitInclusiveTax,
} from "../../src/utils/paidPreview.js";
import { customerImages } from "../../src/services/paidPreviewView.service.js";
import { previewInvoiceLines } from "../../src/services/billOfSupply.service.js";
import { DEFAULT_PAID_PREVIEW_SETTINGS } from "../../src/config/paidPreview.js";
import { SELLER_GSTIN } from "../../src/config/seller.js";
import { paidPreviewSettingsSchema } from "../../src/validators/paidPreview.schema.js";

const d = (value: string | number) => new Prisma.Decimal(value);
const values = {
  fee: d(49),
  softcoverAdjustment: d(49),
  hardcoverAdjustment: d(150),
};
const money = (r: ReturnType<typeof applyPreviewCredit>) => [
  r.advance.toString(),
  r.discount.toString(),
  r.payable.toString(),
];

describe("applyPreviewCredit", () => {
  it("takes the softcover adjustment, all of it the advance", () => {
    expect(money(applyPreviewCredit(d(999), values, "SOFTCOVER"))).toEqual([
      "49",
      "0",
      "950",
    ]);
  });
  it("splits the hardcover adjustment into advance and extra discount", () => {
    expect(money(applyPreviewCredit(d(1499), values, "HARDCOVER"))).toEqual([
      "49",
      "101",
      "1349",
    ]);
  });
  it("never takes pay-now below one rupee", () => {
    expect(money(applyPreviewCredit(d(100), values, "HARDCOVER"))).toEqual([
      "49",
      "50",
      "1",
    ]);
    expect(money(applyPreviewCredit(d(30), values, "SOFTCOVER"))).toEqual([
      "29",
      "0",
      "1",
    ]);
    expect(money(applyPreviewCredit(d(1), values, "SOFTCOVER"))).toEqual([
      "0",
      "0",
      "1",
    ]);
  });
});

const book = (total: number, free: number) =>
  Array.from({ length: total }, (_, i) => ({
    pageId: `p${i + 1}`,
    pageNumber: i + 1,
    isPreviewPage: i < free,
  }));

describe("pickPreviewPages", () => {
  it("counts the free pages toward the percent and takes the lowest others", () => {
    // ceil(75% of 10) = 8, of which 3 are free.
    expect(pickPreviewPages(book(10, 3), 75)).toEqual([
      "p4",
      "p5",
      "p6",
      "p7",
      "p8",
    ]);
  });
  it("works when the free pages are not the first ones", () => {
    const pages = book(4, 0);
    pages[0]!.isPreviewPage = false;
    pages[2]!.isPreviewPage = true;
    expect(pickPreviewPages(pages, 75)).toEqual(["p1", "p2"]);
  });
  it("is empty when the free preview already shows that much", () => {
    expect(pickPreviewPages(book(4, 3), 75)).toEqual([]);
  });
});

describe("pictures of a page that is not free", () => {
  const page = { pageId: "p4", isPreviewPage: false };
  const bought = { status: "PAID", pageIds: ["p4"] };
  it("shows them once the preview fee is paid, and never to someone who has not paid", () => {
    expect(hidesPage(page, null, bought)).toBe(false);
    expect(hidesPage(page, { status: "CREATED" }, { ...bought, status: "LAPSED" })).toBe(false);
    for (const purchase of [null, { ...bought, status: "PENDING" }, { ...bought, status: "REFUNDED" }])
      expect(hidesPage(page, null, purchase)).toBe(true);
    expect(hidesPage({ ...page, pageId: "p7" }, null, bought)).toBe(true);
  });
  it("leaves free pages, paid books and cancelled books as they were", () => {
    expect(hidesPage({ ...page, isPreviewPage: true }, null, null)).toBe(false);
    expect(hidesPage(page, { status: "PAID" }, null)).toBe(false);
    expect(hidesPage(page, { status: "CANCELLED" }, null)).toBe(false);
    expect(hidesPage(page, { status: "CANCELLED" }, { ...bought, status: "REFUNDED" })).toBe(true);
  });
  it("sends the originals or nothing", () => {
    const version = { finalImageUrl: "final", displayImageUrl: "display" };
    expect(customerImages(version, false)).toEqual(version);
    expect(customerImages(version, true)).toEqual({
      finalImageUrl: null,
      displayImageUrl: null,
    });
  });
  it("does not count an unpaid or cancelled order as a paid book", () => {
    expect(
      [null, { status: "CREATED" }, { status: "CANCELLED" }].map(bookIsPaid)
    ).toEqual([false, false, false]);
    expect(bookIsPaid({ status: "PAID" })).toBe(true);
  });
});

const invoice = (changes: Record<string, unknown> = {}) =>
  ({
    fee: d(49),
    invoiceGstin: SELLER_GSTIN,
    invoiceGstRate: d(18),
    buyerState: null,
    ...changes,
  }) as never;

describe("preview fee invoice", () => {
  it("starts from the seller's GSTIN, SAC 998439 and 18 percent", () => {
    expect(DEFAULT_PAID_PREVIEW_SETTINGS).toMatchObject({
      gstin: SELLER_GSTIN,
      sacCode: "998439",
      gstRatePercent: "18",
    });
  });
  it("charges equal CGST and SGST and makes the taxable value the rest", () => {
    const tax = splitInclusiveTax(d(49), d(18), "Uttar Pradesh");
    expect(tax.taxable.toString()).toBe("41.52");
    expect(tax.lines.map((l) => l.amount.toString())).toEqual(["3.74", "3.74"]);
    expect(splitInclusiveTax(d(49), d(18), null).lines).toHaveLength(2);
  });
  it("charges IGST to another state", () => {
    const { title, amounts } = previewInvoiceLines(
      invoice({ buyerState: "Karnataka" })
    );
    expect(title).toBe("Tax Invoice");
    expect(amounts.map((a) => a[0])).toEqual([
      "Taxable value",
      "IGST 18%",
      "Total",
    ]);
  });
  it("is a plain receipt with no tax lines or GSTIN when the GSTIN was cleared", () => {
    const { title, amounts, seller } = previewInvoiceLines(
      invoice({ invoiceGstin: null, invoiceGstRate: null })
    );
    expect(title).toBe("Receipt");
    expect(amounts.map((a) => a[0])).toEqual(["Total"]);
    expect(seller.join()).not.toContain("GSTIN");
  });
});

describe("texts and settings", () => {
  it("fills the placeholders", () => {
    expect(
      fillPlaceholders(
        "{price} {percent} {softcoverOff} {hardcoverOff} {days}",
        {
          ...values,
          previewPercent: 75,
          days: 30,
        }
      )
    ).toBe("49 75 49 150 30");
  });
  it("refuses an adjustment below the fee", () => {
    const settings = {
      enabled: true,
      fee: "49",
      softcoverAdjustment: 40,
      hardcoverAdjustment: 150,
      previewPercent: 75,
      heading: "a",
      description: "b",
      buttonLabel: "c",
      termsText: "d",
    };
    expect(paidPreviewSettingsSchema.safeParse(settings).success).toBe(false);
    expect(
      paidPreviewSettingsSchema.safeParse({
        ...settings,
        softcoverAdjustment: 49,
      }).success
    ).toBe(true);
  });
});

describe("the value declared to the courier", () => {
  it("includes the advance already paid", () => {
    expect(declaredValue({ amount: d(950), previewAdvance: d(49) })).toBe(999);
    expect(declaredValue({ amount: d(999) })).toBe(999);
  });
});
