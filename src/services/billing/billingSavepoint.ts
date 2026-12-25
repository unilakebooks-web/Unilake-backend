// Keeps a billing error from stopping a payment being recorded.
//
// The numbered document is made in the same transaction as the payment, so that a rolled back payment takes no
// serial. The price of that is that an error in the document step would roll the payment back too: the customer
// has paid, Razorpay retries and the same error comes again. The step runs inside a savepoint instead. On any error
// only the step is undone (no row, no serial taken), the error is logged, and the payment goes on without a
// numbered document: the book takes the old bill number, a paid preview fee gets no voucher.

import type { Prisma } from "../../generated/prisma/client.js";
import { logger } from "../../lib/logger.js";

export const BILLING_STEP_FAILED_EVENT = "billing_document_failed_payment_kept";

/**
 * Runs one billing step in a savepoint of the caller's transaction. Returns what the step returns, or null when
 * the step failed and was undone (the failure is logged, never thrown).
 */
export async function runBillingStepInTx<T>(
  tx: Prisma.TransactionClient,
  context: Record<string, unknown>,
  step: () => Promise<T>
): Promise<T | null> {
  await tx.$executeRaw`SAVEPOINT billing_document`;
  try {
    const result = await step();
    await tx.$executeRaw`RELEASE SAVEPOINT billing_document`;
    return result;
  } catch (err) {
    // If this fails too the connection or the transaction is gone and the caller's transaction fails as before.
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT billing_document`;
    logger.error(
      { event: BILLING_STEP_FAILED_EVENT, err, ...context },
      "Billing document could not be made, the payment is recorded without it"
    );
    return null;
  }
}
