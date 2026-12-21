import { createHash, randomBytes } from "node:crypto";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { config } from "../config/env.js";
import { sendEmail } from "../lib/email.js";
import {
  NEWSLETTER_CONFIRM_EXPIRY_MS,
  NEWSLETTER_CONFIRM_KEY_PREFIX,
  NEWSLETTER_CONFIRM_RESEND_GAP_MS,
  NEWSLETTER_WORDING_VERSION,
} from "../config/newsletter.js";
import { DAY_MS } from "../config/reminders.js";
import { NotFoundError } from "../utils/errors.js";
import { isPlaceholderAddress } from "../utils/emailAddress.js";
import { istDayStart } from "../utils/reminderTime.js";
import { renderNewsletterConfirmEmail } from "./campaignEmail.service.js";
import { reserveConfirmationMail } from "./newsletterMailCount.service.js";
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

/**
 * Records a signup and sends the confirmation mail. Never says whether the address was known: a made-up local
 * address, a confirmed one, one asked about a moment ago and a new one all return normally. The mail is skipped
 * (the signup is kept) when it was sent to this address recently or today's confirmation limit is reached.
 */
export async function subscribeToNewsletter(
  input: SubscribeInput,
  now: Date = new Date()
): Promise<void> {
  const email = input.email.trim().toLowerCase();
  if (isPlaceholderAddress(email)) return;

  const existing = await prisma.newsletterSubscriber.findUnique({
    where: { email },
    select: { status: true, confirmSentAt: true },
  });
  if (existing?.status === "CONFIRMED") return;
  if (
    existing?.confirmSentAt &&
    now.getTime() - existing.confirmSentAt.getTime() <
      NEWSLETTER_CONFIRM_RESEND_GAP_MS
  ) {
    return;
  }

  const token = randomBytes(24).toString("base64url");
  const confirm = {
    confirmTokenHash: hashConfirmToken(token),
    confirmExpiresAt: new Date(now.getTime() + NEWSLETTER_CONFIRM_EXPIRY_MS),
  };
  const details = {
    firstName: input.firstName ?? null,
    ageBand: input.ageBand ?? null,
    sourcePage: input.sourcePage,
    wordingVersion: NEWSLETTER_WORDING_VERSION,
  };
  // A second signup keeps the status it has (an unsubscribed or suppressed address stays out until the new
  // confirmation) and only replaces the link.
  await prisma.newsletterSubscriber.upsert({
    where: { email },
    create: { email, ...details, ...confirm },
    update: { ...details, ...confirm },
  });

  const reserved = await reserveConfirmationMail(prisma, istDayStart(now));
  if (!reserved) {
    logger.warn(
      "[Newsletter] Today's confirmation mail limit is reached: signup kept, no mail sent"
    );
    return;
  }
  try {
    const mail = renderNewsletterConfirmEmail({
      confirmUrl: `${config.frontendUrl}/newsletter/confirm?t=${encodeURIComponent(token)}`,
      firstName: input.firstName,
    });
    await sendEmail({ to: email, ...mail });
    await prisma.newsletterSubscriber.updateMany({
      where: { email },
      data: { confirmSentAt: now },
    });
  } catch (err) {
    // The signup stays; the person can ask again. Nothing about the failure is told to the visitor.
    logger.error({ err }, "[Newsletter] Confirmation mail was not sent");
  }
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
  // Guarded on the status and the expiry, so a sweep or a second click cannot be overtaken.
  await prisma.newsletterSubscriber.updateMany({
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
    },
  });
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
