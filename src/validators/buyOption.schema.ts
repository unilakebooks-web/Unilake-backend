import { z } from "zod";
import { seoText } from "./seoText.schema.js";

/** The three cards of the Buy window, as they are named in the address. */
export const BUY_OPTION_KEYS = ["PAID_PREVIEW", "SOFTCOVER", "HARDCOVER"] as const;

export const buyOptionKeyParamSchema = z.enum(BUY_OPTION_KEYS);

export const getBuyOptionUploadUrlSchema = z.object({
  fileName: z.string().min(1, "File name is required"),
  contentType: z
    .string()
    .regex(
      /^image\/(png|jpeg|jpg|webp)$/,
      "Only PNG, JPEG, and WEBP images are allowed"
    ),
});

/**
 * One card. Omitted = unchanged; null or a blank box = back to the built-in picture or wording
 * (same convention as the team member and site setting forms).
 */
export const updateBuyOptionSchema = z
  .object({
    title: seoText(60, "Title"),
    text: seoText(240, "Text"),
    imageKey: z.string().min(1).nullable().optional(),
  })
  .refine((data) => Object.values(data).some((v) => v !== undefined), {
    message: "At least one field must be provided to update",
  });

export type UpdateBuyOptionInput = z.infer<typeof updateBuyOptionSchema>;
