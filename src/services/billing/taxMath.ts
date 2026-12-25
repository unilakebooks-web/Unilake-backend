// GST maths of the Tax Invoice for a lapsed paid preview. The customer paid one amount that already includes
// GST; this splits it back. Everything is whole paise (integers), never floats, so there is no rounding drift,
// and every rounding is half up.
//
// total T (with tax)  ->  taxable = round(T / 1.18)
// seller's state (UP)  ->  CGST = SGST = round(taxable x 9%), no IGST
// any other state      ->  IGST = round(taxable x 18%), no CGST or SGST
// round off = T - (taxable + taxes), shown only when it is not 0.00

import {
  LAPSED_FEE_GST_RATE_BPS,
  SELLER_STATE_CODE,
} from "../../config/billing.js";
import type { BillingPdfInput } from "./billingTypes.js";

/** "49.00" or "49" to 4900 paise. Anything else (negative, 3 decimals, text) is refused, never guessed. */
export function moneyToPaise(value: string): number {
  const match = /^(\d{1,10})(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) throw new RangeError(`Not a money amount: ${value}`);
  return (
    Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0") || "0")
  );
}

/** 4153 paise to "41.53". Negative amounts keep the sign: -1 is "-0.01". */
export function paiseToMoney(paise: number): string {
  if (!Number.isInteger(paise))
    throw new RangeError("Paise must be a whole number");
  const sign = paise < 0 ? "-" : "";
  const abs = Math.abs(paise);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

/** Integer division rounded half up, for a non-negative numerator and a positive denominator. */
function divHalfUp(numerator: number, denominator: number): number {
  return Math.floor((2 * numerator + denominator) / (2 * denominator));
}

export type TaxSplit = {
  taxable: string;
  cgst: string;
  sgst: string;
  igst: string;
  roundOff: string;
  grandTotal: string;
  /** True: CGST and SGST are shown and IGST is hidden. False: IGST is shown and CGST and SGST are hidden. */
  intraState: boolean;
  showRoundOff: boolean;
};

/**
 * @param total       what the customer paid, GST included, as "49.00"
 * @param stateCode   the two digit GST code of the place of supply
 * @param rateBps     GST rate in basis points, 1800 = 18%
 */
export function splitInclusiveTax(
  total: string,
  stateCode: string,
  rateBps: number = LAPSED_FEE_GST_RATE_BPS
): TaxSplit {
  if (!/^\d{2}$/.test(stateCode)) {
    throw new RangeError(`Not a GST state code: ${stateCode}`);
  }
  if (!Number.isInteger(rateBps) || rateBps < 0 || rateBps > 10000) {
    throw new RangeError(`Not a GST rate: ${rateBps}`);
  }

  const totalPaise = moneyToPaise(total);
  const taxable = divHalfUp(totalPaise * 10000, 10000 + rateBps);
  const intraState = stateCode === SELLER_STATE_CODE;

  let cgst = 0;
  let sgst = 0;
  let igst = 0;
  if (intraState) {
    cgst = divHalfUp(taxable * rateBps, 20000); // half the rate
    sgst = cgst;
  } else {
    igst = divHalfUp(taxable * rateBps, 10000);
  }

  const roundOff = totalPaise - (taxable + cgst + sgst + igst);

  return {
    taxable: paiseToMoney(taxable),
    cgst: paiseToMoney(cgst),
    sgst: paiseToMoney(sgst),
    igst: paiseToMoney(igst),
    roundOff: paiseToMoney(roundOff),
    grandTotal: paiseToMoney(totalPaise),
    intraState,
    showRoundOff: roundOff !== 0,
  };
}

/**
 * The tax fields of a Tax Invoice PDF: a hidden line is left out (undefined), so the renderer shows only what
 * the rules allow.
 */
export function taxFieldsForPdf(
  split: TaxSplit
): Pick<
  BillingPdfInput,
  "taxableValue" | "cgst" | "sgst" | "igst" | "roundOff"
> {
  return {
    taxableValue: split.taxable,
    cgst: split.intraState ? split.cgst : undefined,
    sgst: split.intraState ? split.sgst : undefined,
    igst: split.intraState ? undefined : split.igst,
    roundOff: split.showRoundOff ? split.roundOff : undefined,
  };
}
