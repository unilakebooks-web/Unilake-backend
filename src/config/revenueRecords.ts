// The four record lists behind the admin Revenue screen: book revenue, book refunds, paid preview
// revenue and paid preview refunds. Each one lists the records that add up to a figure on the
// overview, for the same dates.

export const REVENUE_RECORD_KINDS = [
  "book-revenue",
  "book-refunds",
  "preview-revenue",
  "preview-refunds",
] as const;
export type RevenueRecordKind = (typeof REVENUE_RECORD_KINDS)[number];

// The paid preview figures of the overview, one per bucket. Revenue lists the fees that were kept
// or are still held, refunds list the fees that were given back or taken back.
export const PREVIEW_REVENUE_BUCKETS = ["held", "used", "taxable"] as const;
export const PREVIEW_REFUND_BUCKETS = [
  "refunded",
  "refundPending",
  "lostDispute",
] as const;
export type PreviewRevenueBucket = (typeof PREVIEW_REVENUE_BUCKETS)[number];
export type PreviewRefundBucket = (typeof PREVIEW_REFUND_BUCKETS)[number];

export const RECORDS_DEFAULT_PAGE_SIZE = 20;
export const RECORDS_MAX_PAGE_SIZE = 100;
