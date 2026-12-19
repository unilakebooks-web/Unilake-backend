import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { config } from "../config/env.js";
import { DAY_MS } from "../config/dataDeletion.js";
import {
  PAYMENT_MESSAGE_PURGE_BATCH,
  PAYMENT_MESSAGE_PURGE_MAX_BATCHES,
} from "../config/paymentMessages.js";
import { minimisePaymentPayload } from "../lib/webhookPayload.js";

// New messages are stored without the payer's personal details (lib/webhookPayload.ts). This sweep removes
// them from the rows that were stored whole, once a row is past the retention period. The row itself stays.

// A field name in the stored text that marks personal details. A quote inside a string value is stored
// escaped, so a value can never look like a field name.
const PERSONAL_FIELD_PATTERN =
  '"(email|contact|card|card_id|vpa|upi|bank|bank_account|wallet|notes|acquirer_data|customer_id|customer_details|token_id)":';

let lastRunAt = 0;

/**
 * Sweep (at most daily). Ships report-only: without PAYMENT_MESSAGE_PURGE=on it changes nothing and only logs
 * how many rows hold personal details and how many of those are past the retention period.
 * Returns the number of rows rewritten (0 while report-only). Razorpay rows only.
 */
export async function purgePaymentMessages(
  now: Date = new Date()
): Promise<number> {
  // The sweeps run every few minutes; once a day is enough here.
  if (now.getTime() - lastRunAt < DAY_MS) return 0;
  lastRunAt = now.getTime();
  const cut = new Date(
    now.getTime() - config.paymentMessageRetentionDays * DAY_MS
  );

  if (!config.paymentMessagePurgeEnabled) {
    const [counts] = await prisma.$queryRaw<{ total: number; due: number }[]>`
      SELECT COUNT(*)::int AS total,
             (COUNT(*) FILTER (WHERE "processedAt" < ${cut}))::int AS due
      FROM "webhook_events"
      WHERE "source" = 'razorpay' AND "payloadJson"::text ~ ${PERSONAL_FIELD_PATTERN}
    `;
    if (counts && counts.total > 0) {
      logger.info(
        { withPersonalDetails: counts.total, due: counts.due },
        "[Payment messages] report only: rows holding personal details, none changed"
      );
    }
    return 0;
  }

  let changed = 0;
  for (let i = 0; i < PAYMENT_MESSAGE_PURGE_MAX_BATCHES; i++) {
    // A rewritten row no longer matches, so each batch is new rows and a stopped run resumes where it was.
    const rows = await prisma.$queryRaw<{ id: string; payloadJson: unknown }[]>`
      SELECT "id", "payloadJson"
      FROM "webhook_events"
      WHERE "source" = 'razorpay' AND "processedAt" < ${cut}
        AND "payloadJson"::text ~ ${PERSONAL_FIELD_PATTERN}
      ORDER BY "processedAt" ASC
      LIMIT ${PAYMENT_MESSAGE_PURGE_BATCH}
    `;
    for (const row of rows) {
      const { count } = await prisma.webhookEvent.updateMany({
        where: { id: row.id },
        data: { payloadJson: minimisePaymentPayload(row.payloadJson) },
      });
      changed += count;
    }
    if (rows.length < PAYMENT_MESSAGE_PURGE_BATCH) break;
  }

  if (changed > 0) {
    logger.info(
      { changed },
      "[Payment messages] removed personal details from rows past the retention period"
    );
  }
  return changed;
}
