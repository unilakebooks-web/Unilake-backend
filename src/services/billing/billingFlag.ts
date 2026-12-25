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
