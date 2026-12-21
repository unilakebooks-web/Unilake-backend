import { z } from "zod";
import {
  MAX_PREVIEW_PERCENT,
  MIN_PREVIEW_FEE,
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

const text = (label: string, max: number) =>
  z
    .string()
    .trim()
    .min(1, `${label} is required`)
    .max(max, `${label} is too long`);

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
        .regex(/^[0-9A-Z]{15}$/, "A GSTIN has 15 letters and digits")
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
      z.coerce
        .number()
        .min(0)
        .max(40, "The GST rate is too high")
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
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "from must be YYYY-MM-DD"),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "to must be YYYY-MM-DD"),
  })
  .refine(
    ({ from, to }) => isRealDate(from) && isRealDate(to),
    "Enter real dates, for example 2027-01-31"
  )
  .refine(({ from, to }) => from <= to, "from must not be after to")
  .refine(
    ({ from, to }) =>
      Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`) <=
      MAX_TAX_REPORT_DAYS * 86_400_000,
    `Choose at most ${MAX_TAX_REPORT_DAYS} days at a time`
  );
