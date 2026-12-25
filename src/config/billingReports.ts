// Constants of the billing document lists, the monthly figures and the GST pack. One place, so a limit can be
// changed without reading a query.

// Lists of billing documents (customer and admin).
export const BILLING_DOCS_DEFAULT_PAGE_SIZE = 25;
export const BILLING_DOCS_MAX_PAGE_SIZE = 100;

// A cancelled document keeps its serial for good, so the reason is required and kept as written.
export const CANCEL_REASON_MIN_LENGTH = 3;
export const CANCEL_REASON_MAX_LENGTH = 300;

// A Refund Voucher or Credit Note prints its reason and the refund reference on the page, so both stay short.
export const REFUND_DOCUMENT_REASON_MAX_LENGTH = 150;
export const REFUND_REF_MAX_LENGTH = 64;

// The ledger sheet of the GST pack is read from the database in pages of this many documents, so a large
// month is never held in memory whole.
export const GST_PACK_LEDGER_PAGE_SIZE = 500;

// Where the stored billing PDFs live in the private bucket: billing/<financial year label>/<type>/<serial>.pdf.
export const BILLING_PDF_KEY_PREFIX = "billing/";

// The first month the summary and the pack can be asked for. No billing document exists before the cut-over.
export const GST_REPORT_FIRST_YEAR = 2026;
export const GST_REPORT_LAST_YEAR = 2100;
