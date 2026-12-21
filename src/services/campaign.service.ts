import { randomBytes } from "node:crypto";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import {
  EMAIL_PLAN,
  SCHEDULE_MAX_LEAD_MS,
  SCHEDULE_MIN_LEAD_MS,
} from "../config/newsletter.js";
import { BROADCAST_AUTO_CANCEL_DAYS } from "../config/reminders.js";
import type {
  BroadcastAudience,
  BroadcastSegment,
} from "../generated/prisma/client.js";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from "../utils/errors.js";
import { istHour } from "../utils/reminderTime.js";
import {
  getBroadcast,
  requireDraft,
  resolveBroadcastRecipients,
  getAllSegmentCounts,
} from "./broadcast.service.js";
import { getWaitingReason } from "./broadcastWaiting.service.js";
import { getReminderSettings } from "./reminderSettings.service.js";
import type {
  CampaignBlockInput,
  CreateCampaignInput,
  UpdateCampaignInput,
} from "../validators/campaign.schema.js";

// ============================================================
// CAMPAIGNS (advertising email): content, segments, schedule, results
// ============================================================
//
// The layer on top of the broadcast service (broadcast.service.ts), which still takes the recipient snapshot,
// claims batches under the shared daily budget and sends. Nothing here sends mail.

const clean = (email: string) => email.trim().toLowerCase();

// -- Content --------------------------------------------------

/** A short readable campaign name for the link tags, with a random end so two campaigns never share one. */
export function makeSlug(subject: string): string {
  const words = subject
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return `${words || "campaign"}-${randomBytes(3).toString("hex")}`;
}

/**
 * The old columns stay filled for a campaign written as blocks (they are required, and the admin list and the
 * old screens read them): the first heading as heading, the paragraphs as message.
 */
export function legacyColumns(
  subject: string,
  blocks: CampaignBlockInput[]
): { heading: string; message: string } {
  const heading = blocks.find((b) => b.type === "heading")?.text ?? subject;
  const message = blocks
    .filter((b) => b.type === "paragraph")
    .map((b) => b.text)
    .join("\n\n");
  return { heading: heading.slice(0, 120), message: message.slice(0, 5000) };
}

/** A segment decides who is reached, so it also decides whether customers who never ticked the box are included. */
export function audienceForSegment(
  segment: BroadcastSegment
): BroadcastAudience {
  return segment === "CUSTOMERS" || segment === "BOUGHT_COMIC"
    ? "OPTED_IN_AND_CUSTOMERS"
    : "OPTED_IN_ONLY";
}

async function requireComic(comicId: string | null | undefined) {
  if (!comicId) return;
  const comic = await prisma.comic.findUnique({
    where: { id: comicId },
    select: { id: true },
  });
  if (!comic) throw new ValidationError("That comic does not exist");
}

export async function createCampaign(
  data: CreateCampaignInput,
  admin: { id: string; email: string }
) {
  if (data.segment === "BOUGHT_COMIC") await requireComic(data.segmentComicId);
  return prisma.broadcast.create({
    data: {
      subject: data.subject,
      ...legacyColumns(data.subject, data.blocks),
      buttonText: null,
      buttonUrl: null,
      audience: data.segment
        ? audienceForSegment(data.segment)
        : (data.audience ?? "OPTED_IN_ONLY"),
      slug: makeSlug(data.subject),
      blocks: data.blocks,
      headerImageUrl: data.headerImageUrl ?? null,
      preheader: data.preheader ?? null,
      segment: data.segment ?? null,
      segmentComicId:
        data.segment === "BOUGHT_COMIC" ? (data.segmentComicId ?? null) : null,
      createdById: admin.id,
      createdByEmail: clean(admin.email),
    },
  });
}

export async function updateCampaign(id: string, data: UpdateCampaignInput) {
  const current = await requireDraft(id);
  const subject = data.subject ?? current.subject;
  const segment = data.segment === undefined ? current.segment : data.segment;
  const segmentComicId =
    segment === "BOUGHT_COMIC"
      ? data.segmentComicId === undefined
        ? current.segmentComicId
        : data.segmentComicId
      : null;
  if (segment === "BOUGHT_COMIC") {
    if (!segmentComicId)
      throw new ValidationError("Choose the comic for this segment");
    await requireComic(segmentComicId);
  }
  const update: Parameters<typeof prisma.broadcast.updateMany>[0]["data"] = {
    ...(data.subject !== undefined ? { subject: data.subject } : {}),
    ...(data.headerImageUrl !== undefined
      ? { headerImageUrl: data.headerImageUrl }
      : {}),
    ...(data.preheader !== undefined ? { preheader: data.preheader } : {}),
    segment,
    segmentComicId,
    // Clearing a segment goes back to the safe default (opted in people only), never to a customer audience.
    ...(segment
      ? { audience: audienceForSegment(segment) }
      : data.audience
        ? { audience: data.audience }
        : data.segment === null
          ? { audience: "OPTED_IN_ONLY" as const }
          : {}),
  };
  if (data.blocks) {
    Object.assign(update, {
      blocks: data.blocks,
      ...legacyColumns(subject, data.blocks),
      buttonText: null,
      buttonUrl: null,
      ...(current.slug ? {} : { slug: makeSlug(subject) }),
    });
  }
  // Guarded on the status, so a Send that lands between the read and the write cannot be edited under.
  const { count } = await prisma.broadcast.updateMany({
    where: { id, status: "DRAFT" },
    data: update,
  });
  if (count === 0)
    throw new ConflictError("This broadcast has already been started.");
  return prisma.broadcast.findUniqueOrThrow({ where: { id } });
}

export async function duplicateBroadcast(
  id: string,
  admin: { id: string; email: string }
) {
  const b = await prisma.broadcast.findUnique({ where: { id } });
  if (!b) throw new NotFoundError("Broadcast not found");
  return prisma.broadcast.create({
    data: {
      subject: b.subject,
      heading: b.heading,
      message: b.message,
      buttonText: b.buttonText,
      buttonUrl: b.buttonUrl,
      audience: b.audience,
      slug: b.blocks ? makeSlug(b.subject) : null,
      ...(b.blocks ? { blocks: b.blocks } : {}),
      headerImageUrl: b.headerImageUrl,
      preheader: b.preheader,
      segment: b.segment,
      segmentComicId: b.segmentComicId,
      createdById: admin.id,
      createdByEmail: clean(admin.email),
    },
  });
}

// -- Audience, capacity ---------------------------------------

export type CapacityWarning =
  | "NO_ROOM"
  | "OVER_KEEP_LIMIT"
  | "OVER_PLAN_LIMIT"
  | "MORE_THAN_ONE_DAY"
  | null;

/**
 * How long a send of `count` mails takes at the current limits, and what the screen should warn about. Pure.
 * The plan limit is the email plan's own (config/newsletter.ts): mail past it is refused by the provider.
 */
export function capacityInfo(
  count: number,
  settings: { dailyBudget: number; reminderReserve: number }
) {
  const dailyCapacity = Math.max(
    0,
    settings.dailyBudget - settings.reminderReserve
  );
  const daysToFinish = dailyCapacity < 1 ? 0 : Math.ceil(count / dailyCapacity);
  let warning: CapacityWarning = null;
  if (dailyCapacity < 1) warning = "NO_ROOM";
  else if (daysToFinish > BROADCAST_AUTO_CANCEL_DAYS)
    warning = "OVER_KEEP_LIMIT";
  else if (Math.min(count, dailyCapacity) > EMAIL_PLAN.dailyLimit)
    warning = "OVER_PLAN_LIMIT";
  else if (daysToFinish > 1) warning = "MORE_THAN_ONE_DAY";
  return {
    capacity: {
      dailyBudget: settings.dailyBudget,
      reminderReserve: settings.reminderReserve,
      dailyCapacity,
      planName: EMAIL_PLAN.name,
      planDailyLimit: EMAIL_PLAN.dailyLimit,
      planMonthlyLimit: EMAIL_PLAN.monthlyLimit,
      keepDays: BROADCAST_AUTO_CANCEL_DAYS,
    },
    daysToFinish,
    warning,
  };
}

/** The exact count of every segment, now, with the old two audiences and the capacity. */
export async function getSegmentCounts(comicId: string | null) {
  const [counts, settings] = await Promise.all([
    getAllSegmentCounts(comicId),
    getReminderSettings(),
  ]);
  return { ...counts, capacity: capacityInfo(0, settings).capacity };
}

/**
 * The people a broadcast reaches. A broadcast that was started (or cancelled after it was) answers from the
 * recipients saved when it started, never from a fresh count; a draft or scheduled one is counted now.
 */
export async function getBroadcastAudience(id: string) {
  const b = await prisma.broadcast.findUnique({ where: { id } });
  if (!b) throw new NotFoundError("Broadcast not found");
  const settings = await getReminderSettings();
  const saved =
    b.sendStartedAt !== null ||
    (b.status === "CANCELLED" && b.approvedCount !== null);
  if (b.status !== "DRAFT" && b.status !== "SCHEDULED" && saved) {
    const count =
      b.sendStartedAt !== null ? b.recipientCount : (b.approvedCount ?? 0);
    return {
      count,
      source: "SNAPSHOT" as const,
      ...capacityInfo(count, settings),
      warning: null,
    };
  }
  const count = (await resolveBroadcastRecipients(b)).length;
  return { count, source: "LIVE" as const, ...capacityInfo(count, settings) };
}

// -- Schedule -------------------------------------------------

/**
 * A scheduled start must be ahead (not in the next few minutes: the sweep runs every few minutes), not months
 * away, and inside the send window in India time, so the sweep can really start it then. Throws ValidationError.
 */
export function checkScheduleTime(
  at: Date,
  now: Date,
  window: { windowStartHour: number; windowEndHour: number }
): void {
  if (at.getTime() < now.getTime() + SCHEDULE_MIN_LEAD_MS) {
    throw new ValidationError("Choose a time at least 10 minutes from now.");
  }
  if (at.getTime() > now.getTime() + SCHEDULE_MAX_LEAD_MS) {
    throw new ValidationError("Choose a time within the next 30 days.");
  }
  const hour = istHour(at);
  if (hour < window.windowStartHour || hour >= window.windowEndHour) {
    throw new ValidationError(
      `Choose a time between ${window.windowStartHour}:00 and ${window.windowEndHour}:00 India time, when emails are allowed to go out.`
    );
  }
}

export async function scheduleBroadcast(
  id: string,
  scheduledAt: Date,
  confirmRecipientCount: number,
  now: Date = new Date()
) {
  const b = await requireDraft(id);
  const settings = await getReminderSettings();
  checkScheduleTime(scheduledAt, now, settings);
  const emails = await resolveBroadcastRecipients(b);
  if (emails.length === 0)
    throw new ValidationError("There is nobody to send this to yet.");
  const info = capacityInfo(emails.length, settings);
  if (info.capacity.dailyCapacity < 1) {
    throw new ValidationError(
      "The daily budget leaves no room for broadcasts. Raise it on the Reminders tab."
    );
  }
  if (info.warning === "OVER_KEEP_LIMIT") {
    throw new ConflictError(
      `At the current limits (${info.capacity.dailyCapacity} a day) this would take about ${info.daysToFinish} days, more than the ${BROADCAST_AUTO_CANCEL_DAYS} days a broadcast is kept. Raise the daily budget on the Reminders tab, or choose the smaller audience.`
    );
  }
  if (emails.length !== confirmRecipientCount) {
    throw new ConflictError(
      `The audience changed: it is now ${emails.length} people, not ${confirmRecipientCount}. Check it and schedule again.`
    );
  }
  const { count } = await prisma.broadcast.updateMany({
    where: { id, status: "DRAFT" },
    data: {
      status: "SCHEDULED",
      scheduledAt,
      approvedCount: emails.length,
      cancelReason: null,
    },
  });
  if (count === 0)
    throw new ConflictError("This broadcast has already been started.");
  logger.info(
    { broadcastId: id, recipients: emails.length },
    "[Broadcast] Scheduled"
  );
  return getBroadcast(id);
}

// -- Results --------------------------------------------------

export async function getBroadcastStats(id: string) {
  const b = await prisma.broadcast.findUnique({
    where: { id },
    select: { id: true, recipientCount: true, sendStartedAt: true },
  });
  if (!b) throw new NotFoundError("Broadcast not found");
  const [byStatus, byDelivery, linkRows, uniqueClickers, sentRows] =
    await Promise.all([
      prisma.broadcastRecipient.groupBy({
        by: ["status"],
        where: { broadcastId: id },
        _count: { _all: true },
      }),
      prisma.broadcastRecipient.groupBy({
        by: ["deliveryStatus"],
        where: { broadcastId: id, deliveryStatus: { not: null } },
        _count: { _all: true },
      }),
      prisma.emailLink.groupBy({
        by: ["targetUrl"],
        where: { broadcastId: id },
        _sum: { clickCount: true },
      }),
      prisma.broadcastRecipient.count({
        where: { broadcastId: id, clickCount: { gt: 0 } },
      }),
      prisma.broadcastRecipient.findMany({
        where: { broadcastId: id, status: "SENT", sentAt: { not: null } },
        select: { email: true, sentAt: true },
      }),
    ]);
  const status = (s: string) =>
    byStatus.find((g) => g.status === s)?._count._all ?? 0;
  const delivery = (s: string) =>
    byDelivery.find((g) => g.deliveryStatus === s)?._count._all ?? 0;

  // Unsubscribed after this mail: an opt-out the person made (no provider reason) after the mail went to them.
  let unsubscribedAfter = 0;
  if (sentRows.length > 0 && b.sendStartedAt) {
    const optOuts = await prisma.emailOptOut.findMany({
      where: {
        email: { in: sentRows.map((r) => r.email) },
        reason: null,
        createdAt: { gte: b.sendStartedAt },
      },
      select: { email: true, createdAt: true },
    });
    const at = new Map(optOuts.map((o) => [o.email, o.createdAt]));
    unsubscribedAfter = sentRows.filter((r) => {
      const when = at.get(r.email);
      return when !== undefined && r.sentAt !== null && when >= r.sentAt;
    }).length;
  }

  const links = linkRows
    .map((l) => ({ url: l.targetUrl, clicks: l._sum.clickCount ?? 0 }))
    .sort((a, c) => c.clicks - a.clicks);
  return {
    recipientCount: b.recipientCount,
    queued: status("PENDING") + status("CLAIMED"),
    sent: status("SENT"),
    delivered: delivery("DELIVERED"),
    bounced: delivery("BOUNCED"),
    complained: delivery("COMPLAINED"),
    failed: status("FAILED"),
    unsubscribedAfter,
    clicks: links.reduce((sum, l) => sum + l.clicks, 0),
    uniqueClickers,
    links,
    waitingReason: await getWaitingReason(id),
    opensTracked: false as const,
  };
}
