import { z } from "zod";
import { formSpamFields } from "./formSpam.schema.js";

// Contact details are deliberately NOT collected. `z.object` strips unknown
// keys, so a stale client still POSTing `email`/`phone` is accepted and those
// fields are discarded - never rejected, and never written.
export const createFeedbackSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Name is required")
    .max(100, "Name must be 100 characters or less"),
  message: z
    .string()
    .trim()
    .min(1, "Message is required")
    .max(2000, "Message must be 2000 characters or less"),
  ...formSpamFields,
});

export const feedbackFilterQuerySchema = z.object({
  status: z
    .enum(["OPEN", "VIEWED", "RESOLVED", "DISMISSED"], {
      message: "Invalid status. Must be OPEN, VIEWED, RESOLVED, or DISMISSED.",
    })
    .optional(),
});

export const updateFeedbackStatusSchema = z.object({
  status: z.enum(["OPEN", "VIEWED", "RESOLVED", "DISMISSED"], {
    message: "Status must be OPEN, VIEWED, RESOLVED, or DISMISSED",
  }),
});