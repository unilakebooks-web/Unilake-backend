import { z } from "zod";
import {
  BILLING_DOCS_DEFAULT_PAGE_SIZE,
  BILLING_DOCS_MAX_PAGE_SIZE,
  CANCEL_REASON_MAX_LENGTH,
  CANCEL_REASON_MIN_LENGTH,
  GST_REPORT_FIRST_YEAR,
  GST_REPORT_LAST_YEAR,
  REFUND_DOCUMENT_REASON_MAX_LENGTH,
  REFUND_REF_MAX_LENGTH,
} from "../config/billingReports.js";
import { parseReportMonth } from "../services/billing/reportMonth.js";

// Params and queries of the billing document routes (customer downloads, the admin list and search, the
// cancel button, the monthly GST figures and the GST pack). Parsed inside the controllers, like the stats
// routes.

export const billingDocumentParamsSchema = z.object({
  id: z.string().uuid("Invalid document ID format"),
});

export const orderBillingDocumentsParamsSchema = z.object({
  orderId: z.string().uuid("Invalid order ID format"),
});

const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use the form YYYY-MM-DD")
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return (
      !Number.isNaN(parsed.getTime()) &&
      parsed.toISOString().slice(0, 10) === value
    );
  }, "Use a real date in the form YYYY-MM-DD");

// The financial year as the number it starts in (2026 is 2026-27) or as it is printed on the serial (26-27).
const financialYear = z
  .string()
  .trim()
  .transform((value, ctx) => {
    const short = /^(\d{2})-(\d{2})$/.exec(value);
    if (short) {
      const start = Number(short[1]);
      if ((start + 1) % 100 === Number(short[2])) return 2000 + start;
    } else if (/^\d{4}$/.test(value)) {
      return Number(value);
    }
    ctx.addIssue({
      code: "custom",
      message: "Use a financial year like 2026 or 26-27",
    });
    return z.NEVER;
  });

export const adminBillingDocumentsQuerySchema = z
  .object({
    docType: z.enum(["BOS", "RV", "INV", "RFV", "CN"]).optional(),
    financialYear: financialYear.optional(),
    status: z.enum(["ISSUED", "CANCELLED"]).optional(),
    q: z.string().trim().min(1).max(100).optional(),
    orderId: z.string().uuid("Invalid order ID format").optional(),
    paidPreviewId: z.string().uuid("Invalid paid preview ID format").optional(),
    from: day.optional(),
    to: day.optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce
      .number()
      .int()
      .min(1)
      .max(BILLING_DOCS_MAX_PAGE_SIZE)
      .default(BILLING_DOCS_DEFAULT_PAGE_SIZE),
  })
  .refine(
    (query) =>
      query.from === undefined ||
      query.to === undefined ||
      query.from <= query.to,
    "The start day is after the end day"
  );

export const cancelBillingDocumentSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(CANCEL_REASON_MIN_LENGTH, "Say why the document is cancelled")
    .max(
      CANCEL_REASON_MAX_LENGTH,
      `Keep the reason within ${CANCEL_REASON_MAX_LENGTH} characters`
    ),
});

// A Refund Voucher or Credit Note, issued by hand. The amount is text so nothing is rounded on the way; left out
// it means the whole original. The reason and the reference are printed on the document, so they stay short.
export const refundDocumentSchema = z.object({
  amount: z
    .string()
    .regex(/^\d{1,8}(\.\d{1,2})?$/, "Enter an amount such as 499 or 499.50")
    .optional(),
  reason: z
    .string()
    .trim()
    .min(CANCEL_REASON_MIN_LENGTH, "Say why the refund is made")
    .max(
      REFUND_DOCUMENT_REASON_MAX_LENGTH,
      `Keep the reason within ${REFUND_DOCUMENT_REASON_MAX_LENGTH} characters`
    ),
  refundRef: z
    .string()
    .trim()
    .min(1)
    .max(REFUND_REF_MAX_LENGTH, `Keep the reference within ${REFUND_REF_MAX_LENGTH} characters`)
    .regex(/^[A-Za-z0-9_./-]+$/, "Use only letters, numbers and _ . / -")
    .optional(),
});

export type RefundDocumentBody = z.infer<typeof refundDocumentSchema>;

export const gstMonthQuerySchema = z.object({
  month: z
    .string()
    .trim()
    .refine((value) => {
      const month = parseReportMonth(value);
      return (
        month !== null &&
        month.year >= GST_REPORT_FIRST_YEAR &&
        month.year <= GST_REPORT_LAST_YEAR
      );
    }, "Use a month in the form YYYY-MM, from 2026"),
});
