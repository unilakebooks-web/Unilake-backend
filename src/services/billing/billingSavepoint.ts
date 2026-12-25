// Keeps a billing error from stopping a payment being recorded.
//
// The numbered document is made in the same transaction as the payment, so that a rolled back payment takes no
// serial. The price of that is that an error in the document step would roll the payment back too: the customer
// has paid, Razorpay retries and the same error comes again. The step runs inside a savepoint instead. On a
// logic or data error only the step is undone (no row, no serial taken), the error is logged, and the payment
// goes on without a numbered document: the book takes the old bill number, a paid preview fee gets no voucher.
//
// An error of the database itself (a deadlock, a lock or statement timeout, a lost connection) is not swallowed:
// it would only leave the payment half recorded for a reason that passes. It goes up, the payment transaction
// fails as it always did and Razorpay delivers the message again.
//
// What is left undone by a swallowed error is not repaired by itself. A book that was paid with the credit of a
// paid preview keeps the old bill number, its credit stays used and the Receipt Voucher of the advance stays
// open, to be settled by hand. The daily team summary counts the orders paid with the new billing on and billed
// the old way, so none goes unseen.

import type { Prisma } from "../../generated/prisma/client.js";
import { logger } from "../../lib/logger.js";

export const BILLING_STEP_FAILED_EVENT = "billing_document_failed_payment_kept";
export const BILLING_STEP_RETRY_EVENT = "billing_document_transient_error";

// Postgres error codes that pass: serialization failure, deadlock, lock not available, statement timeout (and
// the cancellation that comes with it), and the classes of a lost connection or a database shutting down.
const TRANSIENT_CODES = new Set(["40001", "40P01", "55P03", "57014"]);
// Prisma's own codes for the same: a write conflict or deadlock, a pool or connection that failed or timed out.
const TRANSIENT_PRISMA_CODES = new Set([
  "P1001",
  "P1002",
  "P1008",
  "P1017",
  "P2024",
  "P2034",
  // The same kinds as a driver adapter names them.
  "TransactionWriteConflict",
  "ConnectionClosed",
  "SocketTimeout",
  "TooManyConnections",
]);
const TRANSIENT_MESSAGE =
  /deadlock detected|could not serialize|lock timeout|statement timeout|canceling statement|connection terminated|connection closed|ECONNRESET|ETIMEDOUT|EPIPE/i;

/** The strings an error or its causes carry as a code, from the error itself down to its nested causes. */
function codesOf(err: unknown): string[] {
  const codes: string[] = [];
  let at: unknown = err;
  for (let depth = 0; depth < 5 && at && typeof at === "object"; depth += 1) {
    const e = at as Record<string, unknown>;
    const meta = (e.meta ?? {}) as Record<string, unknown>;
    const adapter = (meta.driverAdapterError ?? {}) as Record<string, unknown>;
    const cause = (adapter.cause ?? {}) as Record<string, unknown>;
    for (const value of [
      e.code,
      meta.code,
      cause.originalCode,
      cause.code,
      cause.kind,
    ]) {
      if (typeof value === "string") codes.push(value);
    }
    at = e.cause;
  }
  return codes;
}

/** True for an error of the database that passes with time, so the payment transaction should be retried. */
export function isTransientDatabaseError(err: unknown): boolean {
  const codes = codesOf(err);
  if (
    codes.some(
      (code) =>
        TRANSIENT_CODES.has(code) ||
        TRANSIENT_PRISMA_CODES.has(code) ||
        code.startsWith("08")
    )
  ) {
    return true;
  }
  return err instanceof Error && TRANSIENT_MESSAGE.test(err.message);
}

/**
 * What is safe to log about an error: its type and codes, and a short message only when it is one of ours. A
 * database error's message can echo the values of the row it was writing, which are a customer's details.
 */
function describeError(err: unknown) {
  const name = err instanceof Error ? err.name : typeof err;
  const databaseError = /^(Prisma|DriverAdapter)/.test(name);
  return {
    errorName: name,
    errorCode: codesOf(err).join(",") || undefined,
    errorMessage:
      err instanceof Error && !databaseError
        ? (err.message.split("\n")[0] ?? "").slice(0, 120)
        : undefined,
  };
}

/**
 * Runs one billing step in a savepoint of the caller's transaction. Returns what the step returns, or null when
 * the step failed and was undone (the failure is logged, never thrown). A transient error of the database is
 * thrown instead, so the payment transaction fails and the payment is delivered again.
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
    const transient = isTransientDatabaseError(err);
    // Logged before anything else is tried on the connection, so the original error is never lost.
    logger[transient ? "warn" : "error"](
      {
        event: transient ? BILLING_STEP_RETRY_EVENT : BILLING_STEP_FAILED_EVENT,
        ...context,
        ...describeError(err),
      },
      transient
        ? "Billing document hit a database error that passes, the payment is tried again"
        : "Billing document could not be made, the payment is recorded without it"
    );
    if (transient) throw err;
    // If this fails too the connection or the transaction is gone: the caller's transaction fails, with the
    // error of the step and not the error of the rollback.
    try {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT billing_document`;
    } catch {
      throw err;
    }
    return null;
  }
}
