import { prisma } from "../lib/prisma.js";
import { PER_ADDRESS_WINDOW_MS } from "../config/reminders.js";
import { isInsideSendWindow, istDayStart } from "../utils/reminderTime.js";
import { countBudgetUsed, SPENT_STATUSES } from "./reminder.service.js";
import { getReminderSettings } from "./reminderSettings.service.js";

// Why a broadcast that is SENDING still has people waiting, in words an admin can show. The sweep holds a recipient
// back for three reasons (broadcast.service.ts claimBroadcastBatch): the send window is closed, the address got
// a reminder or another promotion in the last 24 hours, or today's email allowance is used up.

export type WaitingCode =
  "OUTSIDE_WINDOW" | "RECENT_PROMOTION" | "DAILY_ALLOWANCE";

export type WaitingReason = {
  code: WaitingCode;
  message: string;
  /** Recipients still to be sent. */
  pending: number;
  /** Of those, how many got another promotion or a reminder in the last 24 hours. */
  heldRecently: number;
  /** Of the others, how many have to wait for the daily allowance. */
  waitingForAllowance: number;
};

/** Pure: what to tell the admin, or null when nothing is holding the broadcast back. */
export function describeWaiting(input: {
  pending: number;
  heldRecently: number;
  /** What today's allowance still has for a broadcast (can be zero or negative). */
  slots: number;
  insideWindow: boolean;
  windowStartHour: number;
  windowEndHour: number;
}): WaitingReason | null {
  const { pending, heldRecently } = input;
  if (pending <= 0) return null;
  const free = pending - heldRecently;
  const waitingForAllowance = Math.max(0, free - Math.max(0, input.slots));
  const base = { pending, heldRecently, waitingForAllowance };
  const held =
    heldRecently > 0
      ? `${heldRecently} of ${pending} recipients got another promotion or a reminder in the last 24 hours and will be sent after that.`
      : "";
  if (!input.insideWindow) {
    return {
      code: "OUTSIDE_WINDOW",
      message: `Emails only go out between ${input.windowStartHour}:00 and ${input.windowEndHour}:00 India time. The ${pending} remaining recipients will be sent then.${held ? ` ${held}` : ""}`,
      ...base,
    };
  }
  if (free > 0 && waitingForAllowance > 0) {
    return {
      code: "DAILY_ALLOWANCE",
      message: `${held ? `${held} ` : ""}${waitingForAllowance} wait for today's email allowance, which is used up or nearly used up, and will be sent as it frees up.`,
      ...base,
    };
  }
  if (heldRecently > 0) {
    return { code: "RECENT_PROMOTION", message: held, ...base };
  }
  return null;
}

/** The reason for a broadcast that is SENDING and has recipients waiting; null otherwise. */
export async function getWaitingReason(
  broadcastId: string,
  now: Date = new Date()
): Promise<WaitingReason | null> {
  const b = await prisma.broadcast.findUnique({
    where: { id: broadcastId },
    select: { status: true },
  });
  if (b?.status !== "SENDING") return null;
  const waiting = await prisma.broadcastRecipient.findMany({
    where: { broadcastId, status: "PENDING" },
    select: { email: true },
  });
  if (waiting.length === 0) return null;
  const emails = waiting.map((r) => r.email);
  const since = new Date(now.getTime() - PER_ADDRESS_WINDOW_MS);
  const [settings, recentReminders, recentBroadcasts] = await Promise.all([
    getReminderSettings(),
    prisma.reminderSend.findMany({
      where: {
        email: { in: emails },
        claimedAt: { gt: since },
        status: { in: [...SPENT_STATUSES] },
      },
      select: { email: true },
    }),
    prisma.broadcastRecipient.findMany({
      where: {
        email: { in: emails },
        claimedAt: { gt: since },
        status: { in: ["CLAIMED", "SENT"] },
      },
      select: { email: true },
    }),
  ]);
  const held = new Set([
    ...recentReminders.map((r) => r.email),
    ...recentBroadcasts.map((r) => r.email),
  ]);
  const used = await countBudgetUsed(prisma, istDayStart(now));
  const slots =
    settings.dailyBudget -
    Math.max(settings.reminderReserve, used.reminders) -
    used.broadcast -
    used.team;
  return describeWaiting({
    pending: emails.length,
    heldRecently: emails.filter((e) => held.has(e)).length,
    slots,
    insideWindow: isInsideSendWindow(
      now,
      settings.windowStartHour,
      settings.windowEndHour
    ),
    windowStartHour: settings.windowStartHour,
    windowEndHour: settings.windowEndHour,
  });
}
