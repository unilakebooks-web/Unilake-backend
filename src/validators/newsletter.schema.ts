import { z } from "zod";
import { NEWSLETTER_AGE_BANDS } from "../config/newsletter.js";
import { formSpamFields } from "./formSpam.schema.js";

const oneLine = (value: string) => !/[\r\n\t<>]/.test(value);

// The public signup form. The two spam fields are read by guardForm.
export const subscribeSchema = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .email("Enter a valid email address")
    .max(254, "Email must be 254 characters or less"),
  firstName: z
    .string()
    .trim()
    .min(1)
    .max(60, "Name must be 60 characters or less")
    .refine(oneLine, "Name may not contain line breaks or < >")
    .optional(),
  ageBand: z
    .enum(NEWSLETTER_AGE_BANDS, { message: "Invalid age band" })
    .optional(),
  sourcePage: z
    .string()
    .trim()
    .min(1, "sourcePage is required")
    .max(100, "sourcePage is too long")
    .refine(oneLine, "sourcePage must be one line"),
  ...formSpamFields,
});

export type SubscribeInput = z.infer<typeof subscribeSchema>;
