/**
 * Whether the failed print file of an order can be queued again. Drives both the
 * button on the order page and the retry itself.
 */
export function canRetryPdf(order: {
  status: string;
  orderSession: { status: string; filesDeletedAt: Date | null };
}): boolean {
  return (
    order.status !== "CANCELLED" &&
    order.orderSession.status === "PDF_FAILED" &&
    !order.orderSession.filesDeletedAt
  );
}
