import { z } from "zod";
import { VERIFIED_SENDER_DOMAINS } from "../config/newsletter.js";

/** The domain of an address, or null when it is not a plain `name@domain`. */
export const senderDomain = (address: string): string | null => {
  const at = address.lastIndexOf("@");
  return at > 0 && at < address.length - 1 ? address.slice(at + 1) : null;
};

export const updateSenderSchema = z.object({
  fromAddress: z
    .string()
    .trim()
    .toLowerCase()
    .email("Enter a valid email address")
    .max(254, "Address is too long")
    .refine(
      (a) => VERIFIED_SENDER_DOMAINS.includes(senderDomain(a) ?? ""),
      `The address must be on a verified domain: ${VERIFIED_SENDER_DOMAINS.join(", ")}`
    ),
  fromName: z
    .string()
    .trim()
    .min(1, "Name is required")
    .max(60, "Name is too long")
    .refine(
      (n) => !/[\r\n<>"]/.test(n),
      'Name may not contain line breaks or < > "'
    ),
});

export type UpdateSenderInput = z.infer<typeof updateSenderSchema>;
