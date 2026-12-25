// src/services/billing/pdf/billingPdfText.ts
//
// The words and codes printed on the billing documents, in one place. They follow the approved
// document layouts line for line. The line texts below are the ones an accountant may ask to
// reword; each is a single named constant.

import { SELLER_GSTIN, SELLER_NAME } from "../../../config/seller.js";
import type { BillingDocType } from "../billingTypes.js";

export { SELLER_NAME };

/** The seller's phone number, printed under the address on every document. */
export const SELLER_PHONE = "9277163463";

/**
 * The seller's address as printed on the billing documents, with the registration and phone lines.
 * The name comes from the shared seller config; the address lines are the same ones the old bill
 * prints.
 */
export const SELLER_PRINT_LINES = [
  "971, Babulal Karkhana",
  "Jhansi - 284001",
  "Uttar Pradesh",
  `GSTIN: ${SELLER_GSTIN}`,
  `Phone: ${SELLER_PHONE}`,
];

/** HSN code of the printed book (exempt supply). */
export const BOOK_HSN = "4903";

/** SAC code of the Tax Invoice for a lapsed paid preview fee. One constant controls it everywhere. */
export const LAPSED_FEE_SAC = "998391";

/**
 * Printed in front of every amount. The approved layouts show plain figures ("0.00"), so it is
 * empty; set it to "₹" to print the rupee sign on every amount.
 */
export const CURRENCY_PREFIX = "";

export const DOCUMENT_TITLE: Record<BillingDocType, string> = {
  BOS: "Bill of Supply",
  RV: "Receipt Voucher",
  INV: "Tax Invoice",
  RFV: "Refund Voucher",
  CN: "Credit Note",
};

/** The computer generated footer of each document type. */
export const DOCUMENT_FOOTER: Record<BillingDocType, string> = {
  BOS: "* This is a computer generated bill and does not require a physical signature",
  RV: "* This is a computer generated voucher and does not require a physical signature",
  INV: "* This is a computer generated invoice and does not require a physical signature",
  RFV: "* This is a computer generated voucher and does not require a physical signature",
  CN: "* This is a computer generated credit note and does not require a physical signature",
};

// -- Item lines. `kidName` is the child's name; `bookName` is the book as shown on the invoice. ----

export const BOOK_LINE = (kidName: string) => `${kidName}_Personalized Book`;
export const RV_LINE = (kidName: string) =>
  `Booking Advance - Personalized Book (${kidName})`;
export const RFV_LINE = (kidName: string) =>
  `Refund of Booking Advance - Personalized Book (${kidName})`;
export const INV_LINE = (bookName: string) =>
  `Designer Charges (Forfeited Advance) - ${bookName}`;
export const CN_LINE = (kidName: string, partial = false) =>
  `${partial ? "Partial" : "Full"} Refund / Return - ${BOOK_LINE(kidName)}`;

export const BOS_DECLARATION =
  "Declaration: We declare that the goods sold are intended for end user consumption and not for resale.";
export const REVERSE_CHARGE_LINE = "Tax payable on Reverse Charge: No";
export const RV_ADJUST_NOTE =
  "Adjustable against Book Bill of Supply before Offer Valid Till date.";
export const INV_SETTLED_NOTE = (advanceSerial: string) =>
  `Settled against forfeited advance under Advance Ref No. ${advanceSerial}`;
export const CN_NOTE =
  "Note: Issued against Bill of Supply for exempt goods (no GST reversal).";
