import { createHash, randomBytes } from "node:crypto";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { config } from "../config/env.js";
import { sendEmail } from "../lib/email.js";
import {
  NEWSLETTER_CONFIRM_EXPIRY_MS,
  NEWSLETTER_CONFIRM_DAILY_CEILING,
  NEWSLETTER_CONFIRM_KEY_PREFIX,
  NEWSLETTER_CONFIRM_PER_ADDRESS_DAILY,
  NEWSLETTER_CONFIRM_RESEND_GAP_MS,
  NEWSLETTER_CONFIRM_RUN_BUDGET_MS,
  NEWSLETTER_CONFIRM_SPARE_SHARE,
  NEWSLETTER_CONFIRM_SWEEP_BATCH,
  NEWSLETTER_WORDING_VERSION,
} from "../config/newsletter.js";
import {
  CLAIM_TRANSACTION_OPTIONS,
  DAY_MS,
  EMAIL_CLAIM_LOCK_KEY,
} from "../config/reminders.js";
import { NotFoundError } from "../utils/errors.js";
import { isPlaceholderAddress } from "../utils/emailAddress.js";
import { istDayStart } from "../utils/reminderTime.js";
import { renderNewsletterConfirmEmail } from "./campaignEmail.service.js";
import {
  countConfirmationMail,
  reserveConfirmationMail,
} from "./newsletterMailCount.service.js";
import { countBudgetUsed, withSendTimeout } from "./reminder.service.js";
import { getReminderSettings } from "./reminderSettings.service.js";
import { indiaDate } from "./teamMailCount.service.js";
import type { SubscribeInput } from "../validators/newsletter.schema.js";

// ============================================================
// NEWSLETTER SIGNUP (double opt-in)
// ============================================================
//
// The form only records the request and mails a confirmation link; consent exists once the person presses the
// confirm button (a POST, so a mail scanner opening the link changes nothing). Until then the address is never
// part of any audience. The answer to the form is always the same, so the form cannot be used to find out which
// addresses we know.

/** The token is 24 random bytes in base64url. Anything else cannot be one of ours. */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{20,64}$/;

/** Only a hash of the token is stored, so a read of the table cannot be used to confirm someone else's address. */
export const hashConfirmToken = (token: string) =>
  createHash("sha256").update(token).digest("hex");

export type ConfirmState =
  "READY" | "ALREADY_CONFIRMED" | "EXPIRED" | "NOT_FOUND";

type SignupRow = {
  id: string;
  email: string;
  firstName: string | null;
  status: string;
  confirmSentAt: Date | null;
  confirmMailDay: string | null;
  confirmMailCount: number;
};

const SIGNUP_SELECT = {
  id: true,
  email: true,
  firstName: true,
  status: true,
  confirmSentAt: true,
  confirmMailDay: true,
  confirmMailCount: true,
} as const;

/**
 * Books one confirmation mail from what the day's budget has left after the reminder reserve, under the lock the
 * reminder and broadcast claims use, so reminders and broadcasts are never starved (same rule as the team's
 * mails, teamMail.service.ts). Confirmation mails also have a fixed share of that spare (a public form must not be
 * able to drain it) and a daily ceiling. False means no room: nothing is booked.
 */
async function reserveFromSpareBudget(now: Date): Promise<boolean> {
  const settings = await getReminderSettings();
  const dayStart = istDayStart(now);
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${EMAIL_CLAIM_LOCK_KEY}))`;
    const used = await countBudgetUsed(tx, dayStart);
    const spare =
      settings.dailyBudget -
      Math.max(settings.reminderReserve, used.reminders) -
      used.broadcast -
      used.team;
    if (spare < 1) return false;
    const pool =
      settings.dailyBudget - Math.max(settings.reminderReserve, used.reminders);
    const share = Math.min(
      NEWSLETTER_CONFIRM_DAILY_CEILING,
      Math.floor(pool * NEWSLETTER_CONFIRM_SPARE_SHARE)
    );
    if ((await countConfirmationMail(tx, dayStart)) >= share) return false;
    await reserveConfirmationMail(tx, dayStart);
    return true;
  }, CLAIM_TRANSACTION_OPTIONS);
}

export type ConfirmationOutcome = "sent" | "skipped" | "no_budget" | "failed";

/**
 * Sends the confirmation mail of one signup if the address is within its limits (10 minutes apart, 3 tries a day)
 * and the budget has room. The try is written down BEFORE the send, guarded on what the row held (so two
 * instances cannot both send, and a failed update after the send cannot make every sweep send again), and the send
 * carries an idempotency key naming that try. The new link replaces the old one only after the mail was sent, so a
 * failed or refused attempt never breaks a link the person already holds. A failed send counts as a try, so an
 * address that cannot be mailed does not use the budget again and again.
 */
async function sendConfirmation(
  row: SignupRow,
  now: Date
): Promise<ConfirmationOutcome> {
  // A hard bounce or a complaint is final: such an address is never mailed again by the signup form.
  if (row.status === "SUPPRESSED") return "skipped";
  const today = indiaDate(istDayStart(now));
  if (
    row.confirmSentAt &&
    now.getTime() - row.confirmSentAt.getTime() <
      NEWSLETTER_CONFIRM_RESEND_GAP_MS
  ) {
    return "skipped";
  }
  const triesToday = row.confirmMailDay === today ? row.confirmMailCount : 0;
  if (triesToday >= NEWSLETTER_CONFIRM_PER_ADDRESS_DAILY) return "skipped";
  if (!(await reserveFromSpareBudget(now))) {
    logger.info("[Newsletter] No spare email budget: confirmation mail waits");
    return "no_budget";
  }
  const attempt = triesToday + 1;
  const { count } = await prisma.newsletterSubscriber.updateMany({
    where: {
      id: row.id,
      status: { notIn: ["CONFIRMED", "SUPPRESSED"] },
      confirmMailDay: row.confirmMailDay,
      confirmMailCount: row.confirmMailCount,
    },
    data: {
      confirmMailDay: today,
      confirmMailCount: attempt,
      confirmSentAt: now,
    },
  });
  // Another instance took this try, or the row changed: that one sends, this one does not.
  if (count !== 1) return "skipped";

  const token = randomBytes(24).toString("base64url");
  try {
    const mail = renderNewsletterConfirmEmail({
      confirmUrl: `${config.frontendUrl}/newsletter/confirm?t=${encodeURIComponent(token)}`,
      firstName: row.firstName,
    });
    await withSendTimeout(
      sendEmail({
        to: row.email,
        ...mail,
        idempotencyKey: `nl-confirm:${row.id}:${today}:${attempt}`,
      })
    );
  } catch (err) {
    // The signup stays pending without a sent mail; the sweep tries again later. Nothing is told to the visitor.
    logger.error({ err }, "[Newsletter] Confirmation mail was not sent");
    return "failed";
  }
  try {
    await prisma.newsletterSubscriber.updateMany({
      where: {
        id: row.id,
        status: { notIn: ["CONFIRMED", "SUPPRESSED"] },
        confirmMailDay: today,
        confirmMailCount: attempt,
      },
      data: {
        confirmTokenHash: hashConfirmToken(token),
        confirmExpiresAt: new Date(
          now.getTime() + NEWSLETTER_CONFIRM_EXPIRY_MS
        ),
      },
    });
  } catch (err) {
    // The try is already recorded, so this cannot cause another send; the link of this mail is lost and the
    // sweep issues a new one within the limits.
    logger.error({ err }, "[Newsletter] Could not store the confirmation link");
  }
  return "sent";
}

/**
 * Records a signup and tries to send the confirmation mail. The signup is always stored. Never says whether the
 * address was known: a made-up local address, a confirmed one, one that bounced or complained, one asked about a
 * moment ago and a new one all return normally. A row that already holds a valid pending link keeps its details and
 * its link until a new mail has really gone out; one without (a new signup, an expired one, or one that could not be
 * mailed yet) takes the new details, loses any old link, and waits for the mail, which the broadcast sweep sends
 * later if there is no budget now. An address that unsubscribed may sign up again (it chose to come back).
 */
export async function subscribeToNewsletter(
  input: SubscribeInput,
  now: Date = new Date()
): Promise<void> {
  const email = input.email.trim().toLowerCase();
  if (isPlaceholderAddress(email)) return;

  const existing = await prisma.newsletterSubscriber.findUnique({
    where: { email },
    select: {
      ...SIGNUP_SELECT,
      confirmTokenHash: true,
      confirmExpiresAt: true,
    },
  });
  if (existing?.status === "CONFIRMED") return;
  if (existing?.status === "SUPPRESSED") return; // a bounce or a complaint is final: nothing is stored or sent
  if (!existing) {
    const stopped = await prisma.emailOptOut.findUnique({
      where: { email },
      select: { reason: true },
    });
    if (stopped?.reason) return; // the same, for an address the provider reported without a signup row
  }

  const details = {
    firstName: input.firstName ?? null,
    ageBand: input.ageBand ?? null,
    sourcePage: input.sourcePage,
    wordingVersion: NEWSLETTER_WORDING_VERSION,
    confirmExpiresAt: new Date(now.getTime() + NEWSLETTER_CONFIRM_EXPIRY_MS),
  };
  const holdsValidLink =
    !!existing?.confirmTokenHash &&
    !!existing.confirmExpiresAt &&
    existing.confirmExpiresAt > now;

  let row: SignupRow;
  if (!existing) {
    try {
      row = await prisma.newsletterSubscriber.create({
        data: { email, ...details },
        select: SIGNUP_SELECT,
      });
    } catch (err) {
      if ((err as { code?: string }).code === "P2002") return; // the same address signed up a moment ago
      throw err;
    }
  } else if (holdsValidLink) {
    row = existing;
  } else {
    // A second signup keeps the status the row has (an unsubscribed address stays out until the confirmation).
    // A link that has run out but was not swept yet is dropped now, so it cannot be used again.
    row = await prisma.newsletterSubscriber.update({
      where: { email },
      data: { ...details, confirmTokenHash: null },
      select: SIGNUP_SELECT,
    });
  }
  await sendConfirmation(row, now);
}

/**
 * Mails the confirmation to signups that have none yet (no budget at the time, or the send failed), oldest first,
 * while their link could still be used. Stops at the first run without spare budget, and when the run's own time
 * budget is used up. Returns how many were sent.
 */
export async function sendMissingConfirmations(
  now: Date = new Date(),
  runBudgetMs: number = NEWSLETTER_CONFIRM_RUN_BUDGET_MS
): Promise<number> {
  const startedAt = Date.now();
  const rows = await prisma.newsletterSubscriber.findMany({
    where: {
      status: { notIn: ["CONFIRMED", "SUPPRESSED"] },
      confirmTokenHash: null,
      confirmExpiresAt: { gt: now },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: NEWSLETTER_CONFIRM_SWEEP_BATCH,
    select: SIGNUP_SELECT,
  });
  let sent = 0;
  for (const row of rows) {
    if (Date.now() - startedAt > runBudgetMs) break;
    const outcome = await sendConfirmation(row, now);
    if (outcome === "sent") sent += 1;
    if (outcome === "no_budget") break;
  }
  return sent;
}

async function findByToken(token: string) {
  if (!TOKEN_SHAPE.test(token)) return null;
  return prisma.newsletterSubscriber.findUnique({
    where: { confirmTokenHash: hashConfirmToken(token) },
    select: { id: true, email: true, status: true, confirmExpiresAt: true },
  });
}

/** What the confirm page shows before the button. Changes nothing. */
export async function describeConfirmation(
  token: string,
  now: Date = new Date()
): Promise<{ state: ConfirmState }> {
  const row = await findByToken(token);
  if (!row) return { state: "NOT_FOUND" };
  if (row.status === "CONFIRMED") return { state: "ALREADY_CONFIRMED" };
  if (!row.confirmExpiresAt || row.confirmExpiresAt <= now) {
    return { state: "EXPIRED" };
  }
  return { state: "READY" };
}

/**
 * Records the consent: time, source page and wording version are already on the row from the form, the time of
 * the confirmation is stored now. An earlier unsubscribe, bounce or complaint on this address ends here, because
 * the person has just shown the mailbox is theirs and wanted again. Safe to repeat.
 */
export async function confirmSubscription(
  token: string,
  now: Date = new Date()
): Promise<{ confirmed: true }> {
  const row = await findByToken(token);
  if (!row) throw new NotFoundError("This link has expired or is not valid.");
  if (row.status === "CONFIRMED") return { confirmed: true };
  if (!row.confirmExpiresAt || row.confirmExpiresAt <= now) {
    throw new NotFoundError("This link has expired or is not valid.");
  }
  // Guarded on the status and the expiry, so a sweep or a second click cannot be overtaken. The link is used
  // up at once: it cannot be used again, also not after an unsubscribe.
  const { count } = await prisma.newsletterSubscriber.updateMany({
    where: {
      id: row.id,
      status: { not: "CONFIRMED" },
      confirmExpiresAt: { gt: now },
    },
    data: {
      status: "CONFIRMED",
      consentedAt: now,
      unsubscribedAt: null,
      suppressionReason: null,
      confirmTokenHash: null,
      confirmExpiresAt: null,
    },
  });
  if (count !== 1) {
    throw new NotFoundError("This link has expired or is not valid.");
  }
  await prisma.emailOptOut.deleteMany({ where: { email: row.email } });
  logger.info("[Newsletter] Signup confirmed");
  return { confirmed: true };
}

/**
 * Housekeeping, run with the broadcast sweep: deletes signups never confirmed within 7 days (their address is
 * forgotten), drops expired links of the others, and removes old day counters. Returns how many signups it deleted.
 */
export async function sweepNewsletterSignups(
  now: Date = new Date()
): Promise<number> {
  const { count } = await prisma.newsletterSubscriber.deleteMany({
    where: { status: "PENDING", confirmExpiresAt: { lt: now } },
  });
  await prisma.newsletterSubscriber.updateMany({
    where: { confirmTokenHash: { not: null }, confirmExpiresAt: { lt: now } },
    data: { confirmTokenHash: null, confirmExpiresAt: null },
  });
  const oldest = indiaDate(new Date(istDayStart(now).getTime() - 7 * DAY_MS));
  await prisma.systemConfig.deleteMany({
    where: {
      key: {
        startsWith: NEWSLETTER_CONFIRM_KEY_PREFIX,
        lt: `${NEWSLETTER_CONFIRM_KEY_PREFIX}${oldest}`,
      },
    },
  });
  return count;
}
