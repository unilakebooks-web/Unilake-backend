// The four cards and the self check of the monthly GST summary, worked from the facts the queries read. The
// accountant's sample month is the reference: 3,347.00 net cash, 3,249.00 of books, 41.53 of designer charges, 7.48 of
// GST and 49.00 of open advances.
import { describe, expect, it } from "vitest";
import { Prisma } from "../../src/generated/prisma/client.js";
import {
  buildGstSummary,
  type DocTotals,
  type GstSummaryFacts,
} from "../../src/services/billing/gstSummary.service.js";

const D = (value: string | number) => new Prisma.Decimal(value);
const totals = (over: Partial<DocTotals> = {}): DocTotals => ({
  count: 0,
  grandTotal: D(0),
  taxableValue: D(0),
  cgst: D(0),
  sgst: D(0),
  igst: D(0),
  roundOff: D(0),
  ...over,
});

// 2 direct hardcovers at 1,100, 1 converted hardcover (bill 1,049 = 49 advance + 1,000 balance), 1 expired UP
// preview (49), 1 preview still open (49) and 1 preview paid and refunded before supply (49 in, 49 out).
function sampleMonth(): GstSummaryFacts {
  return {
    issued: {
      BOS: totals({ count: 3, grandTotal: D("3249.00") }),
      RV: totals({ count: 4, grandTotal: D("196.00") }),
      INV: totals({
        count: 1,
        grandTotal: D("49.00"),
        taxableValue: D("41.53"),
        cgst: D("3.74"),
        sgst: D("3.74"),
        roundOff: D("-0.01"),
      }),
      RFV: totals({ count: 1, grandTotal: D("49.00") }),
      CN: totals(),
    },
    cash: {
      directBooks: D("2200.00"),
      advances: D("196.00"),
      balances: D("1000.00"),
      bookRefunds: D(0),
      advanceRefunds: D("49.00"),
      fee: null,
      feeGst: null,
      documentsWithoutFee: 6,
    },
    openAtEnd: { amount: D("49.00"), count: 1 },
    openAtStart: { amount: D(0), count: 0 },
  };
}

describe("buildGstSummary, the accountant's sample month", () => {
  const summary = buildGstSummary("2026-12", sampleMonth());

  it("Card 1: net cash collected is 3,347.00 (3,396.00 in, 49.00 refunded)", () => {
    expect(summary.cashCollected.gross).toBe("3396.00");
    expect(summary.cashCollected.refunds).toBe("49.00");
    expect(summary.cashCollected.net).toBe("3347.00");
    expect(summary.cashCollected.directBooks).toBe("2200.00");
    expect(summary.cashCollected.advancesCaptured).toBe("196.00");
    expect(summary.cashCollected.balancesPaid).toBe("1000.00");
  });

  it("Card 2: books 3,249.00 and designer charges 41.53 with the round off apart", () => {
    expect(summary.realRevenue.books.net).toBe("3249.00");
    expect(summary.realRevenue.designerCharges.taxableValue).toBe("41.53");
    expect(summary.realRevenue.designerCharges.roundOff).toBe("-0.01");
    expect(summary.realRevenue.total).toBe("3290.53");
  });

  it("Card 3: one open advance of 49.00", () => {
    expect(summary.openAdvances).toEqual({ amount: "49.00", count: 1 });
  });

  it("Card 4: CGST 3.74 and SGST 3.74 make 7.48; no IGST", () => {
    expect(summary.gstPayable).toEqual({
      cgst: "3.74",
      sgst: "3.74",
      igst: "0.00",
      total: "7.48",
    });
  });

  it("the self check balances: 3,249.00 + 49.00 + 49.00 = 3,347.00", () => {
    expect(summary.selfCheck).toMatchObject({
      books: "3249.00",
      invoiceTotal: "49.00",
      openAdvances: "49.00",
      expectedNetCash: "3347.00",
      netCashCollected: "3347.00",
      difference: "0.00",
      balanced: true,
    });
  });

  it("says no fee is known when no document carries one", () => {
    expect(summary.cashCollected.razorpayFee).toBeNull();
    expect(summary.cashCollected.razorpayFeeGst).toBeNull();
    expect(summary.cashCollected.feesComplete).toBe(false);
    expect(summary.cashCollected.documentsWithoutFee).toBe(6);
  });
});

describe("buildGstSummary, other months", () => {
  it("shows the fees on their own line when they are stored", () => {
    const facts = sampleMonth();
    facts.cash.fee = D("77.12");
    facts.cash.feeGst = D("13.88");
    facts.cash.documentsWithoutFee = 0;
    const s = buildGstSummary("2026-12", facts);
    expect(s.cashCollected.razorpayFee).toBe("77.12");
    expect(s.cashCollected.razorpayFeeGst).toBe("13.88");
    expect(s.cashCollected.feesComplete).toBe(true);
    // The fees never change the cash or the check: they only tie to the payout.
    expect(s.cashCollected.net).toBe("3347.00");
    expect(s.selfCheck.balanced).toBe(true);
  });

  it("a credit note takes books back; the check notices when the cash is not taken back", () => {
    const facts = sampleMonth();
    facts.issued.CN = totals({ count: 1, grandTotal: D("1100.00") });
    const s = buildGstSummary("2026-12", facts);
    expect(s.realRevenue.books.net).toBe("2149.00");
    expect(s.selfCheck.difference).toBe("1100.00");
    expect(s.selfCheck.balanced).toBe(false);
    // The refund of the book arrives as a refund of the order, and the check balances again.
    facts.cash.bookRefunds = D("1100.00");
    expect(buildGstSummary("2026-12", facts).selfCheck.balanced).toBe(true);
  });

  it("an advance paid last month and settled this month is not in this month's cash", () => {
    // 49.00 was paid on 20 Dec and the book bought on 5 Jan: January's bill carries it, January's cash does not.
    const facts: GstSummaryFacts = {
      issued: {
        BOS: totals({ count: 1, grandTotal: D("1049.00") }),
        RV: totals(),
        INV: totals(),
        RFV: totals(),
        CN: totals(),
      },
      cash: {
        directBooks: D(0),
        advances: D(0),
        balances: D("1000.00"),
        bookRefunds: D(0),
        advanceRefunds: D(0),
        fee: null,
        feeGst: null,
        documentsWithoutFee: 0,
      },
      openAtEnd: { amount: D(0), count: 0 },
      openAtStart: { amount: D("49.00"), count: 1 },
    };
    const s = buildGstSummary("2027-01", facts);
    expect(s.cashCollected.net).toBe("1000.00");
    expect(s.realRevenue.books.net).toBe("1049.00");
    expect(s.selfCheck.carriedInAdvances).toBe("49.00");
    expect(s.selfCheck.balanced).toBe(true);
  });

  it("an empty month is all zeros and balanced", () => {
    const empty: GstSummaryFacts = {
      issued: {
        BOS: totals(),
        RV: totals(),
        INV: totals(),
        RFV: totals(),
        CN: totals(),
      },
      cash: {
        directBooks: D(0),
        advances: D(0),
        balances: D(0),
        bookRefunds: D(0),
        advanceRefunds: D(0),
        fee: null,
        feeGst: null,
        documentsWithoutFee: 0,
      },
      openAtEnd: { amount: D(0), count: 0 },
      openAtStart: { amount: D(0), count: 0 },
    };
    const s = buildGstSummary("2026-12", empty);
    expect(s.cashCollected.net).toBe("0.00");
    expect(s.gstPayable.total).toBe("0.00");
    expect(s.selfCheck.balanced).toBe(true);
  });

  it("IGST from an out of state invoice is payable too", () => {
    const facts = sampleMonth();
    facts.issued.INV = totals({
      count: 1,
      grandTotal: D("49.00"),
      taxableValue: D("41.53"),
      igst: D("7.48"),
      roundOff: D("-0.01"),
    });
    const s = buildGstSummary("2026-12", facts);
    expect(s.gstPayable).toEqual({
      cgst: "0.00",
      sgst: "0.00",
      igst: "7.48",
      total: "7.48",
    });
  });
});
