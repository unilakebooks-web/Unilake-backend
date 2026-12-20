import { PRINT_STALLED_MINUTES } from "../config/orderAttention.js";

/**
 * Whether the print file of an order can be queued again: it failed for good, or
 * the order was sent to print and nothing has moved since (the attempts can all
 * fail before the file is marked as being built, or the worker can die while
 * building it). Drives the buttons and the retry itself.
 */
export function canRetryPdf(
  order: {
    status: string;
    cancelRequestedAt?: Date | null;
    orderSession: {
      status: string;
      filesDeletedAt: Date | null;
      updatedAt: Date;
    };
  },
  now: Date = new Date()
): boolean {
  const { status, filesDeletedAt, updatedAt } = order.orderSession;
  if (order.status === "CANCELLED" || order.cancelRequestedAt || filesDeletedAt) return false;
  if (status === "PDF_FAILED") return true;
  return (
    order.status === "CONFIRMED" &&
    (status === "CONFIRMED" || status === "COMPILING_PDF") &&
    now.getTime() - updatedAt.getTime() > PRINT_STALLED_MINUTES * 60 * 1000
  );
}
