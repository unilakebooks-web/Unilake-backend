import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import {
  MAX_CAMPAIGN_BLOCKS,
  MAX_CAMPAIGN_TEXT_CHARS,
  PREHEADER_MAX_CHARS,
} from "../config/newsletter.js";
import { validateBody } from "../middlewares/validateBody.js";
import { validateBodyReadable } from "../middlewares/validateBodyReadable.js";
import {
  createBroadcastSchema,
  updateBroadcastSchema,
} from "./broadcast.schema.js";

// The advertising email layer on top of broadcast.schema.ts. A body without `blocks` (create) or without any of
// the new keys (update) is checked by the old schemas, exactly as before.

/** A link in a bulk email goes out under our name: https only, no `user@` part. Same rule as the button link of an old broadcast. */
function isSafeHttpsUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      parsed.username === "" &&
      parsed.password === ""
    );
  } catch {
    return false;
  }
}

const oneLine = (value: string) => !/[\r\n]/.test(value);

const httpsUrl = (what: string) =>
  z
    .string()
    .trim()
    .max(2000, `${what} is too long`)
    .refine(isSafeHttpsUrl, `${what} must be a valid https:// link`);

export const campaignBlockSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("heading"),
    text: z
      .string()
      .trim()
      .min(1, "Heading is required")
      .max(120, "Heading is too long")
      .refine(oneLine, "Heading must be one line"),
  }),
  z.object({
    type: z.literal("paragraph"),
    text: z
      .string()
      .trim()
      .min(1, "Paragraph is required")
      .max(3000, "Paragraph is too long"),
  }),
  z.object({
    type: z.literal("button"),
    text: z
      .string()
      .trim()
      .min(1, "Button text is required")
      .max(40, "Button text is too long")
      .refine(oneLine, "Button text must be one line"),
    url: httpsUrl("Button link"),
  }),
  z.object({
    type: z.literal("image"),
    url: httpsUrl("Image link"),
    alt: z
      .string()
      .trim()
      .min(1, "Describe the image (alt text) for people who cannot see it")
      .max(150, "Alt text is too long")
      .refine(oneLine, "Alt text must be one line"),
    linkUrl: httpsUrl("Image target link").optional(),
  }),
]);

export const campaignBlocksSchema = z
  .array(campaignBlockSchema)
  .min(1, "Add at least one block")
  .max(MAX_CAMPAIGN_BLOCKS, `At most ${MAX_CAMPAIGN_BLOCKS} blocks`)
  .refine(
    (blocks) =>
      blocks.reduce((sum, b) => sum + ("text" in b ? b.text.length : 0), 0) <=
      MAX_CAMPAIGN_TEXT_CHARS,
    `The text of all blocks together may be at most ${MAX_CAMPAIGN_TEXT_CHARS} characters`
  );

export const BROADCAST_SEGMENTS = [
  "CONFIRMED_SUBSCRIBERS",
  "CUSTOMERS",
  "PREVIEW_NOT_PAID",
  "BOUGHT_COMIC",
  "BIRTH_MONTH",
] as const;

const subject = z
  .string()
  .trim()
  .min(1, "Subject is required")
  .max(150, "Subject is too long")
  .refine(oneLine, "Subject must be one line");

const newFields = {
  headerImageUrl: httpsUrl("Header image link").nullable().optional(),
  preheader: z
    .string()
    .trim()
    .min(1)
    .max(PREHEADER_MAX_CHARS, "Preview line is too long")
    .refine(oneLine, "Preview line must be one line")
    .nullable()
    .optional(),
  segment: z
    .enum(BROADCAST_SEGMENTS, { message: "Unknown segment" })
    .nullable()
    .optional(),
  segmentComicId: z.string().uuid("Invalid comic id").nullable().optional(),
  audience: z.enum(["OPTED_IN_ONLY", "OPTED_IN_AND_CUSTOMERS"]).optional(),
};

const comicRule = (data: {
  segment?: string | null;
  segmentComicId?: string | null;
}) => data.segment !== "BOUGHT_COMIC" || !!data.segmentComicId;
const comicRuleMessage = {
  message: "Choose the comic for this segment",
  path: ["segmentComicId"],
};

export const createCampaignSchema = z
  .object({ subject, blocks: campaignBlocksSchema, ...newFields })
  .refine(comicRule, comicRuleMessage);

export const updateCampaignSchema = z
  .object({
    subject: subject.optional(),
    blocks: campaignBlocksSchema.optional(),
    ...newFields,
  })
  .refine((data) => Object.keys(data).length > 0, "Nothing to update");

export const scheduleBroadcastSchema = z.object({
  scheduledAt: z.iso.datetime({
    offset: true,
    message: "Enter a valid date and time",
  }),
  confirmRecipientCount: z
    .number()
    .int()
    .min(1, "Enter the number of people you saw, at least 1"),
});

/** Keys that only the new layer knows: a PATCH carrying one is checked by updateCampaignSchema. */
const NEW_UPDATE_KEYS = [
  "blocks",
  "headerImageUrl",
  "preheader",
  "segment",
  "segmentComicId",
];

const isCampaignUpdate = (body: unknown): boolean =>
  typeof body === "object" &&
  body !== null &&
  NEW_UPDATE_KEYS.some((key) => key in (body as Record<string, unknown>));

const isCampaignCreate = (body: unknown): boolean =>
  typeof body === "object" && body !== null && "blocks" in body;

const legacyCreate = validateBody(createBroadcastSchema);
const campaignCreate = validateBodyReadable(createCampaignSchema);
const legacyUpdate = validateBody(updateBroadcastSchema);
const campaignUpdate = validateBodyReadable(updateCampaignSchema);

export const validateCreateBroadcast = (
  req: Request,
  res: Response,
  next: NextFunction
) =>
  (isCampaignCreate(req.body) ? campaignCreate : legacyCreate)(req, res, next);

export const validateUpdateBroadcast = (
  req: Request,
  res: Response,
  next: NextFunction
) =>
  (isCampaignUpdate(req.body) ? campaignUpdate : legacyUpdate)(req, res, next);

export type CreateCampaignInput = z.infer<typeof createCampaignSchema>;
export type UpdateCampaignInput = z.infer<typeof updateCampaignSchema>;
export type CampaignBlockInput = z.infer<typeof campaignBlockSchema>;
