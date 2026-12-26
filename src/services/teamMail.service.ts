// Mails to the team: a new paid order, a new contact enquiry and a daily summary. All are off until
// TEAM_ALERT_EMAILS is set. They carry order facts, counts and admin links, never customer details.
// None of them may disturb the payment or the form that triggered it: callers attach a .catch().
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { config } from "../config/env.js";
import {
  TEAM_MAIL_COUNT_RETENTION_DAYS,
  TEAM_MAIL_SEND_TIMEOUT_MS,
  TEAM_MAIL_URGENT_EXTRA_SENDS,
  TEAM_SUMMARY_HOUR,
} from "../config/teamMail.js";
import { istDayStart, istHour } from "../utils/reminderTime.js";
import { sendTeamEmail } from "./notification.service.js";
import { countOrdersBilledTheOldWay } from "./billing/billingFlag.js";
import { countOrdersNeedingAttention } from "./orderAttention.service.js";
import {
  countRefundAttention,
  REFUND_ATTENTION_KEYS,
} from "./refundAttention.service.js";
import { countBudgetUsed } from "./reminder.service.js";
import { getReminderSettings } from "./reminderSettings.service.js";
import {
  CLAIM_TRANSACTION_OPTIONS,
  EMAIL_CLAIM_LOCK_KEY,
} from "../config/reminders.js";
import {
  indiaDate,
  reserveTeamMail,
  TEAM_ENQUIRY_KEY_PREFIX,
  TEAM_MAIL_KEY_PREFIX,
} from "./teamMailCount.service.js";

const SUMMARY_SENT_KEY = "team_summary_sent_on";
const DAY_MS = 24 * 60 * 60 * 1000;

const recipients = (): string[] => config.teamAlertEmails ?? [];

/**
 * Books the mails only if they fit in what the day's email budget has left after the reminder reserve, and
 * within the team's own caps. Under the lock the reminder and broadcast claims use, so the total is never passed.
 * An urgent mail may also use a few sends above both (TEAM_MAIL_URGENT_EXTRA_SENDS).
 */
async function reserveFromSpareBudget(
  mails: number,
  dayStart: Date,
  kind: "order" | "enquiry" | "summary",
  urgent = false
): Promise<boolean> {
  const settings = await getReminderSettings();
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${EMAIL_CLAIM_LOCK_KEY}))`;
    const used = await countBudgetUsed(tx, dayStart);
    const spare =
      settings.dailyBudget -
      Math.max(settings.reminderReserve, used.reminders) -
      used.broadcast -
      used.team;
    const room = urgent ? spare + mails * TEAM_MAIL_URGENT_EXTRA_SENDS : spare;
    return mails <= room && reserveTeamMail(tx, mails, dayStart, kind, urgent);
  }, CLAIM_TRANSACTION_OPTIONS);
}

/** True if the mail went out in time. A send given up on stays counted: it may still arrive. */
async function sendInTime(
  ...mail: Parameters<typeof sendTeamEmail>
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), TEAM_MAIL_SEND_TIMEOUT_MS);
  });
  const result = await Promise.race([sendTeamEmail(...mail), timedOut]);
  clearTimeout(timer);
  if (!result) logger.warn("[Team mail] send timed out");
  return result?.sent === true;
}

/** Sends one mail to each team address, within the day's limit. Returns how many were sent. */
async function sendToTeam(
  kind: "order" | "enquiry" | "summary",
  now: Date,
  subject: string,
  rows: [string, string][],
  path: string,
  linkLabel: string,
  urgent = false
): Promise<number> {
  const to = recipients();
  if (
    !(await reserveFromSpareBudget(to.length, istDayStart(now), kind, urgent))
  ) {
    logger.warn(
      { kind, mails: to.length },
      "[Team mail] skipped, no room in today's limits"
    );
    return 0;
  }
  const link = { href: `${config.frontendUrl}${path}`, label: linkLabel };
  let sent = 0;
  for (const address of to) {
    if (await sendInTime(address, subject, rows, link)) sent += 1;
  }
  return sent;
}

/** Caller: webhook.service applyCapturedPayment, only by the call that flipped the order to paid. */
export async function notifyTeamNewOrder(
  orderId: string,
  now: Date = new Date()
): Promise<number> {
  if (recipients().length === 0) return 0;
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      amount: true,
      currency: true,
      coverType: true,
      couponCode: true,
      countryCode: true,
      paidAfterDeletionAt: true,
      orderSession: { select: { comic: { select: { title: true } } } },
    },
  });
  if (!order) return 0;

  const rows: [string, string][] = [
    ["Order", order.id.slice(0, 8)],
    ["Book", order.orderSession.comic.title],
    ["Cover", order.coverType],
    ["Amount", `${order.currency} ${order.amount.toString()}`],
    ["Country", order.countryCode],
  ];
  if (order.couponCode) rows.push(["Coupon", order.couponCode]);
  if (order.paidAfterDeletionAt) {
    rows.push(["Action needed", "Paid after the preview files were deleted"]);
  }
  return sendToTeam(
    "order",
    now,
    "New paid order",
    rows,
    `/admin/orders/${encodeURIComponent(order.id)}`,
    "Open the order"
  );
}

/** Caller: contactEnquiry.service createContactEnquiry. Says only that there is one. */
export async function notifyTeamNewEnquiry(
  now: Date = new Date()
): Promise<number> {
  if (recipients().length === 0) return 0;
  return sendToTeam(
    "enquiry",
    now,
    "New contact enquiry",
    [],
    "/admin/contact-enquiries",
    "Open contact enquiries"
  );
}

/** True for the one caller that takes today's summary, across instances and restarts. */
async function claimSummary(today: string): Promise<boolean> {
  const { count } = await prisma.systemConfig.updateMany({
    where: { key: SUMMARY_SENT_KEY, value: { not: today } },
    data: { value: today },
  });
  if (count === 1) return true;
  const created = await prisma.systemConfig.createMany({
    data: [{ key: SUMMARY_SENT_KEY, value: today }],
    skipDuplicates: true,
  });
  return created.count === 1;
}

/**
 * The scheduled sweep: once per India day, from 10 am (after the quiet hours). Nothing is sent on a day with nothing to report.
 * Returns how many mails went out.
 */
export async function sendDailyTeamSummary(
  now: Date = new Date()
): Promise<number> {
  if (recipients().length === 0 || istHour(now) < TEAM_SUMMARY_HOUR) return 0;
  const dayStart = istDayStart(now);
  if (!(await claimSummary(indiaDate(dayStart)))) return 0;

  let figures: number[];
  try {
    await prisma.systemConfig.deleteMany({
      where: {
        OR: [
          { key: { startsWith: TEAM_MAIL_KEY_PREFIX } },
          { key: { startsWith: TEAM_ENQUIRY_KEY_PREFIX } },
        ],
        updatedAt: {
          lt: new Date(now.getTime() - TEAM_MAIL_COUNT_RETENTION_DAYS * DAY_MS),
        },
      },
    });
    const [
      paidYesterday,
      attention,
      shipmentFailed,
      awaitingDimensions,
      enquiries,
      refunds,
      failedPages,
      reviewsWaiting,
      billedTheOldWay,
    ] = await Promise.all([
      prisma.order.count({
        where: {
          status: { notIn: ["CREATED", "CANCELLED"] },
          createdAt: {
            gte: new Date(dayStart.getTime() - DAY_MS),
            lt: dayStart,
          },
        },
      }),
      countOrdersNeedingAttention(now),
      prisma.order.count({ where: { status: "SHIPROCKET_FAILED" } }),
      prisma.order.count({
        where: { status: "READY_TO_SHIP", awbNumber: null },
      }),
      prisma.contactEnquiry.count({ where: { status: "OPEN" } }),
      countRefundAttention(now),
      // Pages that gave up in the last day: the customer's book or preview is waiting on them.
      prisma.pageVersion.count({
        where: {
          status: "FAILED",
          updatedAt: { gte: new Date(now.getTime() - DAY_MS) },
        },
      }),
      // Book reviews wait for an admin's approval and are shown nowhere until then.
      prisma.bookReview.count({ where: { status: "PENDING" } }),
      // Orders whose new bill failed and was undone while the payment was kept; settled by hand.
      countOrdersBilledTheOldWay().catch(() => 0),
    ]);
    figures = [
      paidYesterday,
      attention.stuckOrders,
      shipmentFailed,
      awaitingDimensions,
      enquiries,
      ...REFUND_ATTENTION_KEYS.map((key) => refunds[key]),
      failedPages,
      reviewsWaiting,
      billedTheOldWay,
    ];
  } catch (err) {
    // Nothing was sent: give the day back so the next run tries again.
    await prisma.systemConfig.deleteMany({ where: { key: SUMMARY_SENT_KEY } });
    throw err;
  }
  if (figures.every((figure) => figure === 0)) return 0;

  const labels = [
    "Paid orders placed yesterday",
    "Stuck orders",
    "Failed shipments",
    "Orders waiting for parcel dimensions",
    "Open contact enquiries",
    "Cancellations not finished",
    "Cancelled orders with a courier booking still live",
    "Refunds that did not go through",
    "Refunds waiting too long",
    "Refunds made outside the admin panel",
    "Open payment disputes",
    "Pages that failed in the last 24 hours",
    "Book reviews waiting for approval",
    "Orders paid with the new billing on but billed the old way",
  ];
  return sendToTeam(
    "summary",
    now,
    "Daily summary",
    // The last line is there only when it is not zero.
    labels
      .map((label, i): [string, string] => [label, String(figures[i])])
      .filter((_, i) => i < labels.length - 1 || figures[i] !== 0),
    "/admin/overview",
    "Open the admin overview"
  );
}

/**
 * Caller: runpodBalance.service, once per India day and only when the balance is under the limit. Says only the
 * balance (and what was spent since the last reading, if known): nothing about a customer.
 */
export async function notifyTeamLowRunpodBalance(
  balanceUsd: number,
  spentUsd: number | null,
  now: Date = new Date()
): Promise<number> {
  if (recipients().length === 0) return 0;
  const rows: [string, string][] = [["Balance", `$${balanceUsd.toFixed(2)}`]];
  if (spentUsd !== null) {
    rows.push(["Spent since yesterday", `$${spentUsd.toFixed(2)}`]);
  }
  return sendToTeam(
    "summary",
    now,
    `The image generation balance is $${balanceUsd.toFixed(2)}. Please top up so previews and books keep working.`,
    rows,
    "/admin/overview",
    "Open the admin overview",
    true
  );
}

/**
 * Caller: runpodKeepAwake.service, once per India day and only when the image generation endpoint allows fewer
 * workers than expected. Says only the two numbers: nothing about a customer.
 */
export async function notifyTeamRunpodWorkersLow(
  maxWorkers: number,
  expected: number,
  now: Date = new Date()
): Promise<number> {
  if (recipients().length === 0) return 0;
  return sendToTeam(
    "summary",
    now,
    maxWorkers === 0
      ? `The image generation service allows no workers (expected ${expected}), so no pages can be made. Please raise max workers on the endpoint.`
      : `The image generation service allows only ${maxWorkers} workers at once (expected ${expected}). Please raise max workers on the endpoint so pages are made quickly.`,
    [
      ["Max workers now", String(maxWorkers)],
      ["Expected", String(expected)],
    ],
    "/admin/overview",
    "Open the admin overview"
  );
}
