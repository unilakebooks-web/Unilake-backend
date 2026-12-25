// Hands out the next serial number of a billing series. Call it ONLY inside the transaction that inserts the
// document row, so a document that is rolled back takes no number (no gaps) and a retry never takes a second.
//
// The counter is advanced with one INSERT ... ON CONFLICT ... RETURNING, which Postgres runs atomically: two
// documents committing at the same instant get consecutive numbers, never the same one. The first document of
// a new financial year creates that year's row at 1. Same pattern as assignBillNumber in billOfSupply.service.ts.

import type { Prisma } from "../../generated/prisma/client.js";
import type { BillingDocType } from "./billingTypes.js";
import { logger } from "../../lib/logger.js";
import { SERIAL_ALERT_FROM, SERIAL_MAX } from "../../config/billing.js";
import { financialYearOf, fyLabel, istDateOf } from "./fyLabel.js";

export type IssuedSerial = {
  series: BillingDocType;
  financialYear: number;
  seq: number;
  serial: string;
  issueDateIst: Date;
};

/** "BOS-26-27-00001": series, financial year label, five digit number. */
export function formatSerial(
  series: BillingDocType,
  financialYear: number,
  seq: number
): string {
  return `${series}-${fyLabel(financialYear)}-${String(seq).padStart(5, "0")}`;
}

export async function issueSerial(
  tx: Prisma.TransactionClient,
  series: BillingDocType,
  issueDate: Date
): Promise<IssuedSerial> {
  const financialYear = financialYearOf(issueDate);

  const [counter] = await tx.$queryRaw<{ lastSeq: number }[]>`
    INSERT INTO "document_counters" ("series", "financialYear", "lastSeq", "updatedAt")
    VALUES (${series}::"BillingDocType", ${financialYear}, 1, NOW())
    ON CONFLICT ("series", "financialYear")
    DO UPDATE SET "lastSeq" = "document_counters"."lastSeq" + 1, "updatedAt" = NOW()
    RETURNING "lastSeq"
  `;

  if (!counter) {
    // RETURNING always yields the row; this only guards the type.
    throw new Error(
      `Document counter returned no row for ${series} FY ${financialYear}`
    );
  }

  const seq = Number(counter.lastSeq);

  // Alert text is stable so a log alert can match it. Past SERIAL_MAX the serial no longer fits GST's 16
  // characters; the document is still issued (refusing would roll back a customer's payment) and every such
  // document is logged as an error.
  if (seq > SERIAL_MAX) {
    logger.error(
      { event: "billing_serial_over_limit", series, financialYear, seq },
      "Billing serial is past the 5 digit limit and no longer fits GST's 16 characters"
    );
  } else if (seq >= SERIAL_ALERT_FROM) {
    logger.warn(
      { event: "billing_serial_near_limit", series, financialYear, seq },
      "Billing serial is close to the 5 digit limit for this financial year"
    );
  }

  return {
    series,
    financialYear,
    seq,
    serial: formatSerial(series, financialYear, seq),
    issueDateIst: istDateOf(issueDate),
  };
}
