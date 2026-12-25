// The cut-over switch for the new GST billing documents. Off until the team switches it on in system_config
// (key gst_billing_enabled, value "on"), so going live is a switch and not the moment of a deploy. Pass the
// transaction client to read it inside the payment transaction.

import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { GST_BILLING_FLAG_KEY } from "../../config/billing.js";

export async function isGstBillingEnabled(
  tx?: Prisma.TransactionClient
): Promise<boolean> {
  const row = await (tx ?? prisma).systemConfig.findUnique({
    where: { key: GST_BILLING_FLAG_KEY },
    select: { value: true },
  });
  return row?.value === "on";
}

/**
 * How many orders were paid with the new billing switched on and got the old kind of bill number all the same
 * (the new document failed and was undone, see billingSavepoint.ts), so the team can settle them by hand. The
 * switch has no history of its own: the moment it was turned on is taken as the update time of its row, which a
 * later save of the same value moves forward, so the count can only be short, never too long. Zero while the
 * switch is off. The old numbers look like BOS-26-00001 and the new ones like BOS-26-27-00001. Only the last 30
 * days are counted, so an old order settled by hand or forgotten does not stay in every daily summary, and a book
 * bought with the credit of a paid preview that was paid before the switch (it has no Receipt Voucher) is left out:
 * it keeps the old bill on purpose.
 */
export async function countOrdersBilledTheOldWay(): Promise<number> {
  const row = await prisma.systemConfig.findUnique({
    where: { key: GST_BILLING_FLAG_KEY },
    select: { value: true, updatedAt: true },
  });
  if (row?.value !== "on") return 0;
  const [found] = await prisma.$queryRaw<{ count: number }[]>`
    SELECT COUNT(*)::int AS "count"
    FROM "orders" o
    WHERE o."currency" = 'INR'
      AND o."billIssuedAt" >= ${row.updatedAt}
      AND o."billIssuedAt" >= NOW() - INTERVAL '30 days'
      AND o."billNumber" ~ '^BOS-[0-9]{2}-[0-9]{5}$'
      AND NOT EXISTS (
        SELECT 1 FROM "billing_documents" d
        WHERE d."docType"::text = 'BOS' AND d."orderId" = o."id"
      )
      AND (
        o."paidPreviewId" IS NULL
        OR EXISTS (
          SELECT 1 FROM "paid_previews" p
          WHERE p."id" = o."paidPreviewId" AND p."receiptDocumentId" IS NOT NULL
        )
      )`;
  return found?.count ?? 0;
}
