import { z } from "zod";

/** The customer's own erasure request: the word is typed to confirm. */
export const requestErasureSchema = z
  .object({
    confirm: z.literal("DELETE", { message: "Type DELETE to confirm" }),
  })
  .strict();

/** A request recorded by the team for someone who wrote to us. */
export const createDataRequestSchema = z
  .object({
    email: z
      .string()
      .trim()
      .toLowerCase()
      .email("A valid email address is required"),
    type: z.enum(["EXPORT", "ERASE"], { message: "Unknown request type" }),
    // The team replied to the address and got an answer from it.
    confirmedControl: z.literal(true, {
      message: "Confirm that the person controls this email address",
    }),
  })
  .strict();

export const runErasureSchema = z
  .object({
    confirm: z.literal("ERASE", { message: "Type ERASE to confirm" }),
  })
  .strict();

export const refuseDataRequestSchema = z
  .object({
    reason: z.string().trim().min(1, "A reason is required").max(500),
  })
  .strict();

export const listDataRequestsQuerySchema = z.object({
  status: z
    .enum(
      [
        "SCHEDULED",
        "WAITING",
        "RUNNING",
        "DONE",
        "FAILED",
        "REFUSED",
        "CANCELLED",
      ],
      {
        message: "Unknown status",
      }
    )
    .optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export type CreateDataRequestInput = z.infer<typeof createDataRequestSchema>;
export type ListDataRequestsQuery = z.infer<typeof listDataRequestsQuerySchema>;
