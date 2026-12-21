import type { NextFunction, Request, Response } from "express";
import type { ZodSchema } from "zod";
import { ValidationError } from "../utils/errors.js";

// Like validateBody, but the error text is written for the person who reads it (an admin, or a visitor of
// the signup form): "Sender address: The address must be on a verified domain", not "Validation failed -
// fromAddress: ...". Used by the advertising email routes only; every other route keeps validateBody.

/** Words for the field names of the advertising email bodies. */
const LABELS: Record<string, string> = {
  email: "Email address",
  firstName: "First name",
  ageBand: "Child's age band",
  sourcePage: "Source page",
  formAgeMs: "Form",
  subject: "Subject",
  blocks: "Content",
  headerImageUrl: "Header image link",
  preheader: "Preview line",
  segment: "Segment",
  segmentComicId: "Comic",
  audience: "Audience",
  scheduledAt: "Date and time",
  confirmRecipientCount: "Number of people",
  fromAddress: "Sender address",
  fromName: "Sender name",
  type: "Block type",
  text: "text",
  url: "link",
  alt: "image description",
  linkUrl: "image target link",
};

/** "blocks.2.url" becomes "Block 3, link"; "fromAddress" becomes "Sender address"; an empty path has no label. */
export function labelPath(path: PropertyKey[]): string {
  const parts = path.map(String);
  if (parts[0] === "blocks" && /^\d+$/.test(parts[1] ?? "")) {
    const rest = parts.slice(2).map((p) => LABELS[p] ?? p);
    return [`Block ${Number(parts[1]) + 1}`, ...rest].join(", ");
  }
  return parts.map((p) => LABELS[p] ?? p).join(", ");
}

function sentence(message: string): string {
  return /^[A-Z]/.test(message)
    ? message
    : message.charAt(0).toUpperCase() + message.slice(1);
}

export function readableMessages(
  issues: { path: PropertyKey[]; message: string; code?: string }[]
): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const issue of issues) {
    const label = labelPath(issue.path);
    // The library's own type errors read "Invalid input: expected string, received undefined".
    const message = /received undefined/.test(issue.message)
      ? "This is required."
      : /^Invalid input/.test(issue.message)
        ? "This is not valid."
        : sentence(issue.message);
    const line = label ? `${label}: ${message}` : message;
    if (!seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
  }
  return lines.join(" ");
}

export const validateBodyReadable = (schema: ZodSchema<any>) => {
  return (req: Request, res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      return next(new ValidationError(readableMessages(result.error.issues)));
    }
    req.body = result.data;
    return next();
  };
};
