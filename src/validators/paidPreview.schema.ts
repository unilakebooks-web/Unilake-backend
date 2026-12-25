import { z } from "zod";
import {
  MAX_PAID_PREVIEW_VALID_DAYS,
  MAX_PREVIEW_PERCENT,
  MIN_PREVIEW_FEE,
  MIN_PAID_PREVIEW_VALID_DAYS,
  MIN_PREVIEW_PERCENT,
} from "../config/paidPreview.js";

/** Amounts are answered as strings, so they are accepted as strings or numbers. */
const amount = (label: string) =>
  z
    .union(
      [
        z.number(),
        z
          .string()
          .trim()
          .regex(/^\d+(\.\d+)?$/, `${label} must be an amount`),
      ],
      {
        message: `${label} must be an amount`,
      }
    )
    .transform(Number)
    .pipe(
      z
        .number()
        .min(MIN_PREVIEW_FEE, `${label} must be at least ${MIN_PREVIEW_FEE}`)
        .max(100_000, `${label} is too large`)
        .refine(
          (n) => Math.round(n * 100) / 100 === n,
          `${label} can have two decimals at most`
        )
    );

/** The words an admin text may put in curly brackets (see fillPlaceholders). */
export const ALLOWED_PLACEHOLDERS = ["price", "percent", "softcoverOff", "hardcoverOff", "days"];

const text = (label: string, max: number) =>
  z
    .string()
    .trim()
    .min(1, `${label} is required`)
    .max(max, `${label} is too long`)
    .refine(
      (value) => !/<\/?[a-z!][^>]*>/i.test(value),
      `${label} must be plain text, without HTML tags`
    )
    .superRefine((value, ctx) => {
      const unknown = [...value.matchAll(/\{([^{}]*)\}/g)]
        .map((m) => m[1]!)
        .filter((name) => !ALLOWED_PLACEHOLDERS.includes(name));
      if (unknown.length > 0) {
        ctx.addIssue({
          code: "custom",
          message: `${label} has unknown placeholder ${[...new Set(unknown)]
            .map((name) => `{${name}}`)
            .join(", ")}. Allowed: ${ALLOWED_PLACEHOLDERS.map((n) => `{${n}}`).join(", ")}`,
        });
      }
    });

/** 2 digits of state, 5 letters, 4 digits, a letter, an entity digit or letter, Z, a check character. */
const GSTIN_PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const GST_RATE_MESSAGE = "GST rate must be between 0 and 100";

/** Empty means cleared; left out means unchanged. */
const emptyToNull = (value: unknown) =>
  typeof value === "string" && value.trim() === "" ? null : value;

export const paidPreviewSettingsSchema = z
  .object({
    enabled: z.boolean(),
    fee: amount("The fee"),
    softcoverAdjustment: amount("The softcover adjustment"),
    hardcoverAdjustment: amount("The hardcover adjustment"),
    previewPercent: z
      .number()
      .int("The preview percent must be a whole number")
      .min(
        MIN_PREVIEW_PERCENT,
        `The preview percent must be at least ${MIN_PREVIEW_PERCENT}`
      )
      .max(
        MAX_PREVIEW_PERCENT,
        `The preview percent can be at most ${MAX_PREVIEW_PERCENT}`
      ),
    // Left out means unchanged.
    validDays: z
      .number()
      .int("The days must be a whole number")
      .min(
        MIN_PAID_PREVIEW_VALID_DAYS,
        `The days must be at least ${MIN_PAID_PREVIEW_VALID_DAYS}`
      )
      .max(
        MAX_PAID_PREVIEW_VALID_DAYS,
        `The days can be at most ${MAX_PAID_PREVIEW_VALID_DAYS}`
      )
      .optional(),
    heading: text("The heading", 200),
    description: text("The description", 2000),
    buttonLabel: text("The button label", 100),
    termsText: text("The terms", 5000),
    gstin: z.preprocess(
      emptyToNull,
      z
        .string()
        .trim()
        .toUpperCase()
        .regex(GSTIN_PATTERN, "A GSTIN has 15 characters, for example 09ABCDE1234F1Z5")
        .nullable()
        .optional()
    ),
    sacCode: z.preprocess(
      emptyToNull,
      z
        .string()
        .trim()
        .regex(/^\d{4,8}$/, "A SAC code has 4 to 8 digits")
        .nullable()
        .optional()
    ),
    gstRatePercent: z.preprocess(
      emptyToNull,
      z
        .union([z.number(), z.string()], { message: GST_RATE_MESSAGE })
        .transform((v) => (typeof v === "string" ? Number(v.trim()) : v))
        .pipe(
          z
            .number({ message: GST_RATE_MESSAGE })
            .min(0, GST_RATE_MESSAGE)
            .max(100, GST_RATE_MESSAGE)
        )
        .nullable()
        .optional()
    ),
  })
  .refine((v) => v.softcoverAdjustment >= v.fee, {
    message: "The softcover adjustment cannot be less than the fee",
    path: ["softcoverAdjustment"],
  })
  .refine((v) => v.hardcoverAdjustment >= v.fee, {
    message: "The hardcover adjustment cannot be less than the fee",
    path: ["hardcoverAdjustment"],
  });

export type PaidPreviewSettingsInput = z.infer<
  typeof paidPreviewSettingsSchema
>;

// Query of the tax report: real days, in order, and not more than 400 days apart.
const MAX_TAX_REPORT_DAYS = 400;

/** 2026-02-31 matches the pattern but is not a day. */
function isRealDate(value: string): boolean {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export const taxReportQuerySchema = z
  .object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose the first day of the report"),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose the last day of the report"),
  })
  .refine(
    ({ from, to }) => isRealDate(from) && isRealDate(to),
    "Enter real dates, for example 2027-01-31"
  )
  .refine(({ from, to }) => from <= to, "The first day cannot be after the last day")
  .refine(
    ({ from, to }) =>
      Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`) <=
      MAX_TAX_REPORT_DAYS * 86_400_000,
    `Choose at most ${MAX_TAX_REPORT_DAYS} days at a time`
  );

/** The body of the checkout. The state is needed once the new billing is on; the service checks it then. */
export const paidPreviewCheckoutBodySchema = z.object({
  stateCode: z.string().trim().max(10).optional(),
});
