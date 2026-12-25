import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { sendEmail, emailDomain, type SendEmailParams } from "../lib/email.js";
import { config } from "../config/env.js";
import { RESERVATION_WINDOW_MINUTES } from "../config/coupon.js";
import {
  PAID_PREVIEW_VALID_DAYS,
  previewReminderDays,
} from "../config/paidPreview.js";
import { plainAmount } from "../utils/paidPreview.js";
import type { Prisma } from "../generated/prisma/client.js";

// ============================================================
// NOTIFICATION SERVICE - Layer 3
// ============================================================
//
// Six transactional emails to the customer, one per milestone:
//
//   1. notifyPreviewReady      - free preview pages finished      → preview link
//   2. notifyPaymentReceived   - Razorpay payment captured        → preview link
//   3. notifyBookReady         - every paid page finished         → preview link
//   4. notifySentToPrint       - customer committed send-to-print (no button)
//   5. notifyAwbGenerated      - admin packed it, AWB assigned    → tracking link
//   6. notifyOrderDelivered    - Shiprocket reported delivery     (no button)
//
// Wording and layout follow the client's copy for each email (typos fixed).
//
// Not endpoints. Called fire-and-forget from workers, webhook handlers and
// admin flows. Every function follows the same shape:
//   1. Load the minimum data needed for the email
//   2. Build subject + HTML via a template function
//   3. Send via sendEmail (which handles retries)
//   4. Return { sent: true, messageId } or { sent: false, reason } - never throws
//
// Callers still attach a .catch() and swallow: email failure MUST NOT block
// business logic. See Decision D of the notifyUser design.
//
// Exactly-once is the CALLER's job - sendEmail is not idempotent. Each call
// site sits behind a status-guarded flip or webhook dedupe that only one
// invocation can win; see the comment at each call site.
//
// Recipient: OrderSession.notificationEmail, falling back to the Order's
// checkout-time snapshot. The session copy is deliberately left editable after
// payment ("never printed"), so it is the customer's latest choice.

// ============================================================
// SHARED HELPERS
// ============================================================

/**
 * Escapes text for safe interpolation into HTML (element content AND quoted
 * attribute values). Child names come straight from the personalize form, so
 * an unescaped `<` there would let a customer inject markup into an email we
 * send under our own domain.
 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Subjects are plain text, but a newline in a header is never wanted. */
function cleanSubject(subject: string): string {
  return subject.replace(/[\r\n]+/g, " ").trim();
}

// -- Child-name wording ------------------------------------------------------
//
// Every email names the child. When the session has no name these fall back
// to "your child", capitalised only at the start of a sentence, so the copy
// reads naturally either way. All return UNESCAPED text - escape at the point
// of use in HTML; subjects are plain text and are used as-is.

function nameOf(childName: string | null): string | null {
  return childName?.trim() || null;
}

/** "Aarav" | "your child" - mid-sentence. */
function kid(childName: string | null): string {
  return nameOf(childName) ?? "your child";
}

/** "Aarav's" | "your child's" - mid-sentence. */
function kids(childName: string | null): string {
  const name = nameOf(childName);
  return name ? `${name}'s` : "your child's";
}

/** "Aarav's" | "Your child's" - start of a sentence. */
function Kids(childName: string | null): string {
  const name = nameOf(childName);
  return name ? `${name}'s` : "Your child's";
}

/** The customer's preview page for a session - where the buttons in 1–3 land. */
export function previewUrl(sessionId: string): string {
  return `${config.frontendUrl}/personalize/${encodeURIComponent(sessionId)}/preview`;
}

/**
 * The customer's own page for one order, which shows live tracking. Used by
 * email 5's "Track My Order" button only when Shiprocket gave us no tracking
 * link, so the button never disappears.
 */
function orderPageUrl(orderId: string): string {
  return `${config.frontendUrl}/dashboard/orders/${encodeURIComponent(orderId)}`;
}

// Support contacts shown in every email's footer. The footer tells customers
// not to reply and to use these instead.
const SUPPORT_EMAIL = "support@unilakekids.com";
const SUPPORT_WHATSAPP_DISPLAY = "9277163463";
/** wa.me needs the full international number: +91 (India), no plus sign. */
const SUPPORT_WHATSAPP_LINK = "https://wa.me/919277163463";

/**
 * The client-specified CTA colour: green. This shade is dark enough for the
 * white 16px button text to pass WCAG AA (≈5:1); brighter greens fall short.
 */
const BUTTON_GREEN = "#15803D";

/** The session's current address, else the Order's checkout-time copy. */
function resolveRecipient(
  sessionEmail: string | null | undefined,
  orderEmail?: string | null
): string | null {
  return sessionEmail?.trim() || orderEmail?.trim() || null;
}

/**
 * Wraps a per-email body in a consistent header + footer. Keeps all
 * emails visually consistent - brand tweaks land here in one place.
 *
 * Deliberately minimal - no logo, just clean typography - by decision. The
 * footer carries the client's "automated mail, don't reply" notice and the
 * support contacts. (Replies are still routed to a real inbox - see
 * REPLY_TO_ADDRESS in lib/email.ts - in case someone replies anyway.)
 */
function renderEmailShell(bodyHtml: string): string {
  return `
<!DOCTYPE html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Unilake Kids</title>
  </head>
  <body style="margin:0;padding:0;background:#f4f4f4;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#222;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f4f4;padding:32px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:8px;overflow:hidden;">
            <tr>
              <td style="padding:32px 40px 16px 40px;border-bottom:1px solid #eee;">
                <div style="font-size:22px;font-weight:600;color:#1a1a1a;">Unilake Kids</div>
              </td>
            </tr>
            <tr>
              <td style="padding:32px 40px;font-size:16px;line-height:1.6;color:#333;">
                ${bodyHtml}
              </td>
            </tr>
            <tr>
              <td style="padding:24px 40px;border-top:1px solid #eee;font-size:13px;line-height:1.6;color:#888;">
                <div>This is an automated mail. Please do not reply to it. For further queries:</div>
                <div style="margin-top:8px;">Mail at: <a href="mailto:${SUPPORT_EMAIL}" style="color:#555;">${SUPPORT_EMAIL}</a></div>
                <div>WhatsApp: <a href="${SUPPORT_WHATSAPP_LINK}" style="color:#555;">${SUPPORT_WHATSAPP_DISPLAY}</a></div>
                <div style="margin-top:12px;">© Unilake Kids</div>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>
  `.trim();
}

/**
 * The one call-to-action style used by every email. Inline styles only -
 * Gmail strips <style> blocks.
 *
 * The button alone, no raw URL beneath it. Plain-text-only clients still get
 * the address: htmlToPlainText in lib/email.ts renders every link as
 * "label: url" when it builds the text part.
 */
function renderButton(href: string, label: string): string {
  return `
    <p style="margin:24px 0;">
      <a href="${escapeHtml(href)}" style="display:inline-block;padding:12px 24px;background:${BUTTON_GREEN};color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600;">${escapeHtml(label)}</a>
    </p>
  `.trim();
}

/**
 * Common return shape from every notify function. `sent: false` never
 * throws - the caller doesn't need to distinguish "email failed" from
 * "email intentionally skipped." Both are swallowed.
 */
type NotifyResult =
  | { sent: true; messageId: string }
  | { sent: false; reason: string };

/**
 * Wraps sendEmail with the try/catch semantic the notification service
 * needs: never throw upward. Returns a structured result so callers can
 * log it if they want, but never surface it to the customer flow.
 */
async function safeSend(
  to: string,
  subject: string,
  html: string,
  extra?: Pick<SendEmailParams, "attachments" | "idempotencyKey">
): Promise<NotifyResult> {
  try {
    const result = await sendEmail({
      to,
      subject: cleanSubject(subject),
      html,
      ...extra,
    });
    return { sent: true, messageId: result.messageId };
  } catch (err) {
    logger.error(
      { toDomain: emailDomain(to), subject, err },
      "[Notification] Email send failed, swallowing to protect caller"
    );
    return {
      sent: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Everything the session-keyed emails (1–4) need, in one query. */
async function loadSessionContext(orderSessionId: string) {
  return prisma.orderSession.findUnique({
    where: { id: orderSessionId },
    select: {
      id: true,
      notificationEmail: true,
      childName: true,
      order: { select: { notificationEmail: true } },
    },
  });
}

/** Everything the order-keyed emails (5–6) need, in one query. */
async function loadOrderContext(orderId: string) {
  return prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      notificationEmail: true,
      trackingUrl: true,
      orderSession: {
        select: {
          id: true,
          notificationEmail: true,
          childName: true,
        },
      },
    },
  });
}

// ============================================================
// EMAIL TEMPLATES (per-notification body builders)
// ============================================================
//
// Every interpolated value is escaped here, at the point of use - the
// callers pass raw strings.

//
// Wording is the client's own copy, with only obvious typos fixed. Each email
// has exactly the content the client specified - no extra lines, no comic
// title - and a green button only where the client asked for one (1, 2, 3, 5).

type BodyArgs = { childName: string | null };

/** "Let's make some magic," over "The Unilake Team" - the sign-off block. */
function renderSignOff(closing: string): string {
  return `<p>${escapeHtml(closing)}<br />The Unilake Team</p>`;
}

/** 1. Preview Created - the sneak peek. */
function renderPreviewReadyBody(args: BodyArgs & { link: string }): string {
  const name = nameOf(args.childName);
  const buttonLabel = name ? `View ${name}'s Preview` : "View Your Child's Preview";

  return `
    <p>Hi,</p>
    <p>We at Unilake have just finished putting together the first few pages of ${escapeHtml(kids(args.childName))} personalized story, as per your request, and we wanted to share a quick sneak peek with you.</p>
    <p>You can view the early cinematic illustrations here:</p>
    ${renderButton(args.link, buttonLabel)}
    <p>Take a look and let us know what you think so far. If you love the direction this concept is heading, you can approve it on that page to get the full adventure finalized.</p>
    ${renderSignOff("Regards,")}
  `.trim();
}

/** 2. Payment Successful - "The Reassurance". */
function renderPaymentReceivedBody(args: BodyArgs & { link: string }): string {
  return `
    <p>Hi,</p>
    <p>We got your payment! Thank you for trusting us to create something special for ${escapeHtml(kid(args.childName))}. Our systems are currently spinning up the rest of the pages and piecing the full story together. You can always check the progress and view the full book once it's ready right from your dashboard.</p>
    ${renderButton(args.link, "Go to My Dashboard")}
    <p>We'll email you the second the full book is ready for your review.</p>
    ${renderSignOff("Cheers,")}
  `.trim();
}

/** 3. Full Book Generated - "The Crucial Action". */
function renderBookReadyBody(args: BodyArgs & { link: string }): string {
  return `
    <p>Hi,</p>
    <p>${escapeHtml(Kids(args.childName))} complete storybook has been generated, and it looks incredible.</p>
    <p>Before we send it for PRINT, we need your final thumbs-up. We want to make sure you are 100% happy with how ${escapeHtml(kid(args.childName))} looks in the story.</p>
    <p><strong>Next step:</strong> Click the link below to read through the digital book. Once you're happy with it, just hit the "Send to Print" button on the page.</p>
    ${renderButton(args.link, "Review the Full Book")}
    <p><strong>Note:</strong> We won't print anything until you click the "Send to Print" button on our website, so make sure you do it.</p>
    ${renderSignOff("Cheers,")}
  `.trim();
}

/** 4. Sent for Print - "The Anticipation Builder". No button, by spec. */
function renderSentToPrintBody(args: BodyArgs): string {
  return `
    <p>Hi,</p>
    <p>You hit print, and we went straight to work!</p>
    <p>${escapeHtml(Kids(args.childName))} book is officially in the printing queue. It takes our team a couple of days to print, bind, and quality-check the physical book to make sure the colors pop and the cover looks perfect, and it should reach you in about 7 to 8 working days from today.</p>
    <p>We'll send you one more update with a tracking link the moment it leaves our facility.</p>
    ${renderSignOff("Cheers,")}
  `.trim();
}

/** 5. Shipped - "The Handoff". */
function renderAwbGeneratedBody(args: BodyArgs & { trackingLink: string }): string {
  return `
    <p>Hi,</p>
    <p>Great news, ${escapeHtml(kids(args.childName))} personalized book has left the Unilake facility and is in the hands of our delivery partners!</p>
    <p>You can watch its journey right to your doorstep using the Shiprocket tracking link below:</p>
    ${renderButton(args.trackingLink, "Track My Order")}
    <p>We can't wait for you to see it in person.</p>
    ${renderSignOff("Cheers,")}
  `.trim();
}

/** 6. Delivered - "The Peak Experience". No button, by spec. */
function renderOrderDeliveredBody(args: BodyArgs): string {
  return `
    <p>Hi,</p>
    <p>${escapeHtml(Kids(args.childName))} book has officially been delivered!</p>
    <p>We hope this story brings a massive smile to ${escapeHtml(kids(args.childName))} face. Don't forget to check out the fun activities included inside the book to keep the adventure going.</p>
    <p>A quick tip before you dive in: take a look at the back cover. There is a special QR code waiting for you. Scan it to unlock exclusive cashbacks and discounts for your next Unilake adventure!</p>
    ${renderSignOff("Happy reading,")}
  `.trim();
}

// ============================================================
// PUBLIC API - one function per milestone
// ============================================================

/**
 * 1. Free preview pages finished. Pre-payment, so there is no Order - the
 * session's address is the only one.
 * Caller: generationWorker, on maybeMarkPreviewComplete → "ready".
 */
export async function notifyPreviewReady(
  orderSessionId: string
): Promise<NotifyResult> {
  const session = await loadSessionContext(orderSessionId);
  if (!session) {
    logger.warn({ orderSessionId }, "[Notification] notifyPreviewReady, session not found, skipping");
    return { sent: false, reason: "session_not_found" };
  }

  const to = resolveRecipient(session.notificationEmail);
  if (!to) return { sent: false, reason: "no_recipient_email" };

  return safeSend(
    to,
    `${Kids(session.childName)} story preview is ready`,
    renderEmailShell(
      renderPreviewReadyBody({
        childName: session.childName,
        link: previewUrl(session.id),
      })
    )
  );
}

/**
 * 2. Razorpay payment captured and paid-page generation queued.
 * Caller: webhook.service handlePaymentCaptured, after the GENERATING_PAID flip.
 */
export async function notifyPaymentReceived(
  orderSessionId: string
): Promise<NotifyResult> {
  const session = await loadSessionContext(orderSessionId);
  if (!session) {
    logger.warn({ orderSessionId }, "[Notification] notifyPaymentReceived, session not found, skipping");
    return { sent: false, reason: "session_not_found" };
  }

  const to = resolveRecipient(session.notificationEmail, session.order?.notificationEmail);
  if (!to) return { sent: false, reason: "no_recipient_email" };

  return safeSend(
    to,
    `Woohoo! ${Kids(session.childName)} book is officially happening 🚀`,
    renderEmailShell(
      renderPaymentReceivedBody({
        childName: session.childName,
        // "Go to My Dashboard" deliberately lands on the book's preview page -
        // where the paid pages appear as they generate - by decision.
        link: previewUrl(session.id),
      })
    )
  );
}

/**
 * 3. Every paid page finished - the customer now picks variants.
 * Caller: generationWorker, on maybeMarkPaidReady → "ready" (both the success
 * path and the failure-with-earlier-success edge).
 */
export async function notifyBookReady(
  orderSessionId: string
): Promise<NotifyResult> {
  const session = await loadSessionContext(orderSessionId);
  if (!session) {
    logger.warn({ orderSessionId }, "[Notification] notifyBookReady, session not found, skipping");
    return { sent: false, reason: "session_not_found" };
  }

  const to = resolveRecipient(session.notificationEmail, session.order?.notificationEmail);
  if (!to) return { sent: false, reason: "no_recipient_email" };

  return safeSend(
    to,
    `${Kids(session.childName)} full story is ready to be sent to print. We are waiting for your approval.`,
    renderEmailShell(
      renderBookReadyBody({
        childName: session.childName,
        link: previewUrl(session.id),
      })
    )
  );
}

/**
 * 4. Customer committed their selections with Send to Print.
 * Caller: session.service sendToPrint, fresh-commit path only.
 */
export async function notifySentToPrint(
  orderSessionId: string
): Promise<NotifyResult> {
  const session = await loadSessionContext(orderSessionId);
  if (!session) {
    logger.warn({ orderSessionId }, "[Notification] notifySentToPrint, session not found, skipping");
    return { sent: false, reason: "session_not_found" };
  }

  const to = resolveRecipient(session.notificationEmail, session.order?.notificationEmail);
  if (!to) return { sent: false, reason: "no_recipient_email" };

  return safeSend(
    to,
    `${Kids(session.childName)} book has been sent for print.`,
    renderEmailShell(
      renderSentToPrintBody({
        childName: session.childName,
      })
    )
  );
}

/**
 * 5. Admin entered final dimensions; AWB assigned and pickup scheduled.
 * Reads Order.trackingUrl, which Phase B writes alongside the AWB.
 * Caller: shiprocket.service pushDimensionsAssignAwbAndSchedulePickup.
 */
export async function notifyAwbGenerated(orderId: string): Promise<NotifyResult> {
  const order = await loadOrderContext(orderId);
  if (!order) {
    logger.warn({ orderId }, "[Notification] notifyAwbGenerated, order not found, skipping");
    return { sent: false, reason: "order_not_found" };
  }

  const to = resolveRecipient(order.orderSession.notificationEmail, order.notificationEmail);
  if (!to) return { sent: false, reason: "no_recipient_email" };

  return safeSend(
    to,
    `It's on the way! Track ${kids(order.orderSession.childName)} book`,
    renderEmailShell(
      renderAwbGeneratedBody({
        childName: order.orderSession.childName,
        // Shiprocket's tracking page when we have it; otherwise the
        // customer's own order page, which shows tracking - so the button
        // is never missing.
        trackingLink: order.trackingUrl || orderPageUrl(order.id),
      })
    )
  );
}

/**
 * 6. Shiprocket webhook flipped Order.status to DELIVERED.
 * Caller: shiprocket.service processShiprocketStatusUpdate.
 */
export async function notifyOrderDelivered(
  orderId: string
): Promise<NotifyResult> {
  const order = await loadOrderContext(orderId);
  if (!order) {
    logger.warn({ orderId }, "[Notification] notifyOrderDelivered, order not found, skipping");
    return { sent: false, reason: "order_not_found" };
  }

  const to = resolveRecipient(order.orderSession.notificationEmail, order.notificationEmail);
  if (!to) return { sent: false, reason: "no_recipient_email" };

  return safeSend(
    to,
    `Special delivery for ${kid(order.orderSession.childName)}!`,
    renderEmailShell(
      renderOrderDeliveredBody({
        childName: order.orderSession.childName,
      })
    )
  );
}

// ============================================================
// REMINDER EMAILS (feature 5): A, B and C
// ============================================================
//
// Unlike the six emails above these are built here but SENT by services/reminder.service.ts, which
// claims each reminder first and sends it with an idempotency key (exactly once). Rules built into every template:
//   - the subject never contains the child's name (sendEmail logs subjects), it names the book instead;
//   - B is strictly about the order: no promotion, coupon, cover image or review request;
//   - the deletion date and the coupon appear only when the caller passes them (the admin set them);
//   - every interpolated value is escaped here, at the point of use.

export type ReminderEmailKind =
  | "PREVIEW_UNFINISHED"
  | "BOOK_NOT_SENT"
  | "REVIEW_REQUEST";

export type ReminderEmailArgs = {
  kind: ReminderEmailKind;
  /** Position of this send in the admin's list (0 is the first) and how many there are in all. */
  step: number;
  total: number;
  childName: string | null;
  bookTitle: string;
  /** Public cover image of the book, used by A only. */
  coverUrl: string | null;
  /** Where the button goes: the preview page (A, B) or the customer's review page (C). */
  link: string;
  /** C only: the Google review link, offered beside the button as a second way to review. */
  googleUrl?: string | null;
  /** A, last send only: the day the preview is deleted, already formatted. */
  deletionDate: string | null;
  /** A, last send only: an active public coupon code. */
  couponCode: string | null;
  /** A and C: the link of the "stop these emails" page. B: the "stop reminders about this book" page. */
  stopUrl: string;
  /**
   * False when no earlier reminder of this kind went to this customer (earlier send times were missed or
   * not yet due): a send that is last in the list then reads as an ordinary reminder, never as a "final
   * reminder" to someone who has not been reminded before. Omitted = as the list position says.
   */
  alreadyReminded?: boolean;
};

const SUBJECT_TITLE_MAX = 40;
/** The hidden line an inbox shows beside the subject. */
const PREHEADER_MAX = 110;

/** Cuts to `max` characters with an ellipsis. By characters, not UTF-16 units: a cut must never land inside an emoji or a Devanagari letter. */
function truncateByChars(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : text;
}

function subjectTitle(title: string): string {
  return truncateByChars(title.replace(/\s+/g, " ").trim(), SUBJECT_TITLE_MAX);
}

/** Which of the first, middle or last wording a send uses (a single send uses the first). */
function reminderVariant(
  step: number,
  total: number
): "first" | "middle" | "last" {
  if (total <= 1 || step === 0) return "first";
  return step >= total - 1 ? "last" : "middle";
}

/**
 * A hidden line that inboxes show beside the subject. Placed right after <body> so it comes before the
 * visible "Unilake Kids" header, which would otherwise be what the inbox previews.
 */
function withPreheader(html: string, preheader: string): string {
  const hidden = `<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;color:#f4f4f4;">${escapeHtml(preheader)}</div>`;
  // A function, not a string: a "$1" or "$&" in the admin's first line must not be read as a pattern.
  return html.replace(/(<body[^>]*>)/i, (tag) => `${tag}${hidden}`);
}

function renderReminderFooterLine(
  text: string,
  linkLabel: string,
  url: string
): string {
  return `<p style="margin:24px 0 0 0;font-size:13px;line-height:1.6;color:#888;">${escapeHtml(text)} <a href="${escapeHtml(url)}" style="color:#555;">${escapeHtml(linkLabel)}</a></p>`;
}

export function renderReminderEmail(args: ReminderEmailArgs): {
  subject: string;
  html: string;
} {
  const listVariant = reminderVariant(args.step, args.total);
  const isLastInList = listVariant === "last";
  const variant =
    isLastInList && args.alreadyReminded === false ? "middle" : listVariant;
  const title = subjectTitle(args.bookTitle);
  const name = nameOf(args.childName);
  const bodyOf = (...parts: string[]) => parts.filter(Boolean).join("\n    ");

  if (args.kind === "PREVIEW_UNFINISHED") {
    const subject =
      variant === "first"
        ? `Your ${title} story preview is waiting`
        : variant === "middle"
          ? `Your ${title} preview is still saved`
          : `Your ${title} preview: a final reminder`;
    const preheader =
      variant === "first"
        ? "It only takes a minute to look it over."
        : variant === "middle"
          ? "Pick up right where you left off."
          : "Your preview is saved and ready when you are.";
    const buttonLabel = name
      ? `View ${name}'s Preview`
      : "View Your Child's Preview";
    const cover = args.coverUrl
      ? `<img src="${escapeHtml(args.coverUrl)}" alt="${escapeHtml(args.bookTitle)} cover" width="200" style="display:block;max-width:100%;height:auto;border-radius:6px;margin:0 0 16px 0;" />`
      : "";
    // The deletion date and the coupon belong to the last send in the list, whatever its wording.
    const lastExtras = isLastInList
      ? `${args.deletionDate ? `<p>This preview is kept until <strong>${escapeHtml(args.deletionDate)}</strong>, then it is deleted.</p>` : ""}
    ${args.couponCode ? `<p>If it helps, use code <strong>${escapeHtml(args.couponCode)}</strong> at checkout.</p>` : ""}`
      : "";
    const intro =
      variant === "first"
        ? `<p>${escapeHtml(Kids(args.childName))} personalized story preview is ready and waiting for you.</p>
    <p>Come back and take another look whenever you like:</p>`
        : variant === "middle"
          ? `<p>A quick note that ${escapeHtml(kids(args.childName))} story preview is still saved for you. You can pick up right where you left off:</p>
    ${lastExtras}`
          : `<p>This is our final reminder about ${escapeHtml(kids(args.childName))} story preview.</p>
    ${lastExtras}`;
    const outro =
      variant === "first"
        ? "<p>If you love it, approve it on that page and we will create the full adventure.</p>"
        : "";
    const html = renderEmailShell(
      bodyOf(
        cover,
        "<p>Hi,</p>",
        intro,
        renderButton(args.link, buttonLabel),
        outro,
        renderSignOff("Cheers,"),
        renderReminderFooterLine(
          "You are receiving this because you made a story preview on Unilake.",
          "Stop these emails",
          args.stopUrl
        )
      )
    );
    return {
      subject: cleanSubject(subject),
      html: withPreheader(html, preheader),
    };
  }

  if (args.kind === "BOOK_NOT_SENT") {
    const subject =
      variant === "first"
        ? `Your ${title} storybook is ready for your approval`
        : variant === "middle"
          ? `Your ${title} storybook is still waiting for you`
          : `Your ${title} storybook: a final reminder`;
    const preheader =
      variant === "first"
        ? "We will not print anything until you say so."
        : variant === "middle"
          ? "It is ready whenever you are."
          : "Need help? Our team is happy to assist.";
    const intro =
      variant === "first"
        ? `<p>${escapeHtml(Kids(args.childName))} storybook is ready, and we are waiting for your go-ahead before we print it.</p>
    <p>Look through the book and press "Send to Print" when you are happy with it:</p>`
        : variant === "middle"
          ? `<p>A gentle reminder: ${escapeHtml(kids(args.childName))} storybook is ready and has not been sent to print yet.</p>`
          : `<p>This is our final reminder that ${escapeHtml(kids(args.childName))} storybook is ready and waiting for your approval.</p>
    <p>If anything in the book is not right, contact us using the details below and we will help.</p>`;
    const note =
      variant === "last"
        ? ""
        : `<p><strong>Note:</strong> We will not print anything until you press "Send to Print".</p>`;
    const html = renderEmailShell(
      bodyOf(
        "<p>Hi,</p>",
        intro,
        renderButton(args.link, "Review the Full Book"),
        note,
        renderSignOff("Cheers,"),
        renderReminderFooterLine(
          "This reminder is about your order.",
          "Stop reminders about this book",
          args.stopUrl
        )
      )
    );
    return {
      subject: cleanSubject(subject),
      html: withPreheader(html, preheader),
    };
  }

  // REVIEW_REQUEST
  const first = variant === "first";
  const subject = first
    ? `How was your ${title} book?`
    : "A small favour, if you have a minute";
  const preheader = first
    ? "A short review means a lot to our small team."
    : "Two lines is plenty.";
  const intro = first
    ? `<p>We hope ${escapeHtml(kids(args.childName))} ${escapeHtml(args.bookTitle)} book has been enjoyed since it arrived.</p>
    <p>If you have a minute, a short review helps other families find us and means a lot to our small team:</p>`
    : `<p>If ${escapeHtml(kids(args.childName))} book brought a smile, we would be grateful for a short review of ${escapeHtml(args.bookTitle)}:</p>`;
  const html = renderEmailShell(
    bodyOf(
      "<p>Hi,</p>",
      intro,
      renderButton(args.link, "Leave a Review"),
      args.googleUrl
        ? `<p>Prefer Google? <a href="${escapeHtml(args.googleUrl)}">Review us on Google</a></p>`
        : "",
      first ? "<p>Thank you for choosing Unilake.</p>" : "",
      renderSignOff(first ? "Happy reading," : "Thank you,"),
      renderReminderFooterLine(
        "You are receiving this because you ordered a book from Unilake.",
        "Stop these emails",
        args.stopUrl
      )
    )
  );
  return {
    subject: cleanSubject(subject),
    html: withPreheader(html, preheader),
  };
}

// -- Admin broadcast (email D, feature 5) ------------------------------------

export type BroadcastEmailArgs = {
  subject: string;
  heading: string;
  message: string;
  buttonText: string | null;
  buttonUrl: string | null;
  /** True when the recipient ticked the marketing box; false when included only because they ordered. */
  optedIn: boolean;
  stopUrl: string;
};

/** The admin's text is plain: blank lines separate paragraphs, a single newline is a line break. Escaped. */
function renderBroadcastParagraphs(message: string): string {
  return message
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${escapeHtml(p).replace(/\r?\n/g, "<br />")}</p>`)
    .join("\n    ");
}

export function renderBroadcastEmail(args: BroadcastEmailArgs): {
  subject: string;
  html: string;
} {
  const firstLine = args.message.trim().split(/\r?\n/)[0] ?? "";
  const preheader = truncateByChars(firstLine, PREHEADER_MAX);
  const html = renderEmailShell(
    [
      `<h2 style="margin:0 0 16px 0;font-size:20px;color:#222;">${escapeHtml(args.heading)}</h2>`,
      renderBroadcastParagraphs(args.message),
      args.buttonText && args.buttonUrl
        ? renderButton(args.buttonUrl, args.buttonText)
        : "",
      renderSignOff("Cheers,"),
      renderReminderFooterLine(
        args.optedIn
          ? "You are receiving this because you chose to hear from Unilake."
          : "You are receiving this because you ordered from Unilake.",
        "Unsubscribe",
        args.stopUrl
      ),
    ]
      .filter(Boolean)
      .join("\n    ")
  );
  return {
    subject: cleanSubject(args.subject),
    html: withPreheader(html, preheader),
  };
}

// ---------------------------------------------------------------------------------------------
// Automatic data deletion (feature 6): the customer paid after the files of their preview were deleted.
// ---------------------------------------------------------------------------------------------

/** "We received your payment, but the book could not be made": no link to a book, only what happens next. */
function renderPaidAfterDeletionBody(args: BodyArgs): string {
  return `
    <p>Hi,</p>
    <p>We received your payment for ${escapeHtml(kids(args.childName))} personalized book. Thank you.</p>
    <p>Unfortunately we could not start making the book: the preview and the photo had already been deleted for your privacy before your payment arrived.</p>
    <p>Nothing more is needed from you right now. Our team will contact you shortly to put this right, either with a new photo for the book or a full refund. You can also write to us at any time using the details below.</p>
    ${renderSignOff("Regards,")}
  `.trim();
}

/**
 * Payment captured on a session whose files were already deleted. Caller: webhook.service handlePaymentCaptured,
 * once per order (after the guarded paidAfterDeletionAt write), fire-and-forget. No link to a book.
 */
export async function notifyPaidAfterDeletion(
  orderSessionId: string
): Promise<NotifyResult> {
  const session = await loadSessionContext(orderSessionId);
  if (!session) {
    logger.warn({ orderSessionId }, "[Notification] notifyPaidAfterDeletion, session not found, skipping");
    return { sent: false, reason: "session_not_found" };
  }

  const to = resolveRecipient(session.notificationEmail, session.order?.notificationEmail);
  if (!to) return { sent: false, reason: "no_recipient_email" };

  return safeSend(
    to,
    "We received your payment: we will contact you about your book",
    renderEmailShell(renderPaidAfterDeletionBody({ childName: session.childName }))
  );
}


// ---------------------------------------------------------------------------------------------
// Cancellations and refunds.
// ---------------------------------------------------------------------------------------------

function renderRefundBody(
  args: BodyArgs & { amount: string; cancelled: boolean; reference: string }
): string {
  const what = args.cancelled
    ? `Your order for ${escapeHtml(kids(args.childName))} personalized book has been cancelled, and we have started your refund of <strong>${escapeHtml(args.amount)}</strong>.`
    : `We have started a refund of <strong>${escapeHtml(args.amount)}</strong> for your order of ${escapeHtml(kids(args.childName))} personalized book.`;
  return `
    <p>Hi,</p>
    <p>${what}</p>
    <p>The money goes back to the way you paid. It usually reaches your account in 5 to 7 working days.</p>
    <p>Order reference: ${escapeHtml(args.reference)}</p>
    ${renderSignOff("Regards,")}
  `.trim();
}

/** Where the money stands when an order is cancelled. */
export type CancelledRefund = (
  | { state: "started"; amount: string }
  | { state: "waiting" }
  | { state: "refunded"; amount: string }
  | { state: "none" }
) & {
  /** Cancelled by the system: paid after the coupon hold ran out, with no use left. */
  couponLimit?: boolean;
  /** Cancelled by the system: paid with a preview credit that was already used or had ended. */
  previewCreditGone?: boolean;
  /** Some of the money was paid back outside Razorpay, so not to the way the customer paid. */
  paidOutside?: boolean;
};

function renderCancelledBody(
  args: BodyArgs & { refund: CancelledRefund; reference: string }
): string {
  const lines = [
    `Your order for ${escapeHtml(kids(args.childName))} personalized book has been cancelled.`,
  ];
  if (args.refund.couponLimit) {
    lines.push(
      `Your coupon was held for ${RESERVATION_WINDOW_MINUTES} minutes. Your payment arrived after that, when the coupon had no uses left, so we could not make the book at the discounted price and are returning your payment in full. You are welcome to create a new preview and order again.`
    );
  }
  if (args.refund.previewCreditGone) {
    lines.push(
      "The amount you paid included your paid preview credit, which had already been used or had ended when the payment arrived, so we are returning your payment in full. You are welcome to order again."
    );
  }
  if (args.refund.state === "started") {
    lines.push(
      `We have started your refund of <strong>${escapeHtml(args.refund.amount)}</strong>. It goes back to the way you paid and usually reaches your account in 5 to 7 working days.`
    );
  } else if (args.refund.state === "waiting") {
    // Nothing was accepted yet, so nothing is promised about the money arriving.
    lines.push(
      "Your refund has not gone through yet. Our team is looking after it, and we will email you when it is on its way."
    );
  } else if (args.refund.state === "refunded") {
    lines.push(
      `<strong>${escapeHtml(args.refund.amount)}</strong> of your payment has already been refunded${args.refund.paidOutside ? "" : " to the way you paid"}.`
    );
  }
  return `
    <p>Hi,</p>
    ${lines.map((line) => `<p>${line}</p>`).join("\n    ")}
    <p>Order reference: ${escapeHtml(args.reference)}</p>
    ${renderSignOff("Regards,")}
  `.trim();
}

/**
 * An order was cancelled, by an admin or because it was paid too late for its coupon.
 * Caller: refund.service, once per order (after the guarded cancelNotifiedAt write),
 * fire-and-forget.
 */
export async function notifyOrderCancelled(
  orderId: string,
  refund: CancelledRefund
): Promise<NotifyResult> {
  const order = await loadOrderContext(orderId);
  if (!order) return { sent: false, reason: "order_not_found" };

  const to = resolveRecipient(order.orderSession.notificationEmail, order.notificationEmail);
  if (!to) return { sent: false, reason: "no_recipient_email" };

  return safeSend(
    to,
    "Your order is cancelled",
    renderEmailShell(
      renderCancelledBody({
        childName: order.orderSession.childName,
        refund,
        reference: orderId.slice(0, 8),
      })
    )
  );
}

/**
 * Razorpay accepted a refund we asked for. Caller: refund.service, once per refund (after the
 * guarded notifiedAt write), fire-and-forget.
 */
export async function notifyRefundAccepted(
  orderId: string,
  amount: string,
  currency: string
): Promise<NotifyResult> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      status: true,
      notificationEmail: true,
      orderSession: { select: { notificationEmail: true, childName: true } },
    },
  });
  if (!order) return { sent: false, reason: "order_not_found" };

  const to = resolveRecipient(order.orderSession.notificationEmail, order.notificationEmail);
  if (!to) return { sent: false, reason: "no_recipient_email" };

  const cancelled = order.status === "CANCELLED";
  return safeSend(
    to,
    cancelled ? "Your order is cancelled and your refund is on its way" : "Your refund is on its way",
    renderEmailShell(
      renderRefundBody({
        childName: order.orderSession.childName,
        amount: `${currency} ${amount}`,
        cancelled,
        reference: orderId.slice(0, 8),
      })
    )
  );
}

/**
 * Tells the team that the day's free preview page count has reached a share of
 * the daily cap ("warning") or the cap itself ("reached"). Goes to the support
 * inbox, never throws.
 */
export async function notifyPreviewCapAlert(
  kind: "warning" | "reached",
  used: number,
  cap: number
): Promise<NotifyResult> {
  const headline =
    kind === "reached"
      ? "The daily limit of free preview pages has been reached"
      : "Free preview pages today are close to the daily limit";
  const body = `
    <p style="margin:0 0 16px 0;">${escapeHtml(headline)}.</p>
    <p style="margin:0 0 16px 0;">Free preview pages accepted today (UTC): <strong>${escapeHtml(String(used))}</strong> of <strong>${escapeHtml(String(cap))}</strong>.</p>
    <p style="margin:0;">${
      kind === "reached"
        ? "New free previews and regenerations are refused until tomorrow (UTC). Paid books are not affected. To allow more, raise the daily limit setting."
        : "If this is a normal busy day, consider raising the daily limit setting before it is reached."
    }</p>`;
  return safeSend(SUPPORT_EMAIL, headline, renderEmailShell(body));
}

// -- Data requests -----------------------------------------------------------
// The address is passed in: after an erasure it is no longer stored anywhere.

export async function notifyDataErasureRequested(
  to: string,
  runAfter: Date
): Promise<NotifyResult> {
  const date = runAfter.toLocaleDateString("en-IN", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "Asia/Kolkata",
  });
  const body = `
    <p style="margin:0 0 16px 0;">We received your request to delete your data.</p>
    <p style="margin:0 0 16px 0;">It will be deleted on or after <strong>${escapeHtml(date)}</strong>. This cannot be undone.</p>
    <p style="margin:0;">If you did not ask for this, or changed your mind, sign in and cancel the request before that date, or write to us.</p>`;
  return safeSend(to, "We will delete your data", renderEmailShell(body));
}

export async function notifyDataErased(
  to: string,
  notCovered: readonly string[] = []
): Promise<NotifyResult> {
  const left =
    notCovered.length === 0
      ? ""
      : `
    <p style="margin:16px 0 8px 0;">Your email address was never verified, so these were not covered. Write to us from that address if you want them deleted too:</p>
    <ul style="margin:0;">${notCovered.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`;
  const body = `
    <p style="margin:0 0 16px 0;">Your data has been deleted, as you asked.</p>
    <p style="margin:0;">We keep what the law and our accounts need about past orders, such as amounts, dates and bill numbers, without your name, street address, phone number or email. This is our last email about your account.</p>${left}`;
  return safeSend(to, "Your data has been deleted", renderEmailShell(body));
}

export async function notifyDataErasureRefused(
  to: string,
  type: "EXPORT" | "ERASE",
  reason: string
): Promise<NotifyResult> {
  const what = type === "ERASE" ? "delete" : "send a copy of";
  const body = `
    <p style="margin:0 0 16px 0;">We could not complete your request to ${what} your data.</p>
    <p style="margin:0;">Reason: ${escapeHtml(reason)}</p>`;
  return safeSend(to, "About your data request", renderEmailShell(body));
}


/**
 * A payment made in an earlier payment window (the price or coupon changed after it was opened) is
 * being sent back. Caller: extraPayment.service, at most once for each wording.
 */
export async function notifyExtraPaymentRefund(
  orderId: string,
  amount: string,
  onItsWay: boolean
): Promise<NotifyResult> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      status: true,
      notificationEmail: true,
      orderSession: {
        select: { id: true, notificationEmail: true, childName: true },
      },
    },
  });
  if (!order) return { sent: false, reason: "order_not_found" };

  const to = resolveRecipient(order.orderSession.notificationEmail, order.notificationEmail);
  if (!to) return { sent: false, reason: "no_recipient_email" };

  const state = onItsWay
    ? `We have started a full refund of <strong>${escapeHtml(amount)}</strong>. It goes back to the way you paid and usually reaches your account in 5 to 7 working days.`
    : `We are sending <strong>${escapeHtml(amount)}</strong> back to you in full. The refund has not gone through yet. Our team is looking after it, and we will email you when it is on its way.`;
  const next =
    order.status === "CREATED"
      ? `<p>Your order is not paid yet. You can pay the current price from your preview page.</p>
    ${renderButton(previewUrl(order.orderSession.id), "Go to My Preview")}`
      : order.status === "CANCELLED"
        ? ""
        : "<p>Your order and the payment for it are not affected.</p>";
  return safeSend(
    to,
    onItsWay ? "Your refund is on its way" : "We are refunding your payment",
    renderEmailShell(`
    <p>Hi,</p>
    <p>We received a payment for ${escapeHtml(kids(order.orderSession.childName))} personalized book from an earlier payment window. The price or coupon changed after that window was opened, so we could not use the payment for your order.</p>
    <p>${state}</p>
    ${next}
    <p>Order reference: ${escapeHtml(orderId.slice(0, 8))}</p>
    ${renderSignOff("Regards,")}
  `.trim())
  );
}

/** Tells the support inbox that such a refund needs a person, for example when Razorpay refused it. */
export async function notifyTeamExtraPaymentStuck(
  orderId: string,
  razorpayPaymentId: string,
  amount: string
): Promise<NotifyResult> {
  return sendTeamEmail(
    SUPPORT_EMAIL,
    "A refund has not gone through: check it in Razorpay",
    [
      ["Payment", razorpayPaymentId],
      ["Amount", amount],
    ],
    {
      href: `${config.frontendUrl}/admin/orders/${encodeURIComponent(orderId)}`,
      label: "Open the order",
    }
  );
}

// -- Team alerts -------------------------------------------------------------
// To the team's own addresses (services/teamMail.service.ts). Callers pass only what the team needs to open
// the admin screen: never a customer's name, address, phone number or email.

export async function sendTeamEmail(
  to: string,
  subject: string,
  rows: readonly (readonly [label: string, value: string])[],
  link: { href: string; label: string }
): Promise<NotifyResult> {
  const lines = rows
    .map(
      ([label, value]) =>
        `<p style="margin:0 0 8px 0;">${escapeHtml(label)}: <strong>${escapeHtml(value)}</strong></p>`
    )
    .join("\n    ");
  const body = `
    <p style="margin:0 0 16px 0;">${escapeHtml(subject)}</p>
    ${lines}
    ${renderButton(link.href, link.label)}`;
  return safeSend(to, subject, renderEmailShell(body));
}

// -- Paid preview --------------------------------------------------------------

export function renderPreviewReminderEmail(args: {
  sessionId: string;
  childName: string | null;
  keptUntil: Date;
  stopUrl: string;
  /** The reminder: 1, 7 or 25 days after the payment (see previewReminderDays). */
  day: number;
  /** The days this purchase is valid for; 30 when not given. */
  validDays?: number;
  fee: Prisma.Decimal;
  softcoverOff: Prisma.Decimal;
  hardcoverOff: Prisma.Decimal;
}): { subject: string; html: string } {
  const until = args.keptUntil.toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata" });
  const validDays = args.validDays ?? PAID_PREVIEW_VALID_DAYS;
  const daysLeft = Math.max(validDays - args.day, 0);
  const reminderDays = previewReminderDays(validDays);
  const fee = `₹${plainAmount(args.fee)}`;
  const left = `${daysLeft} ${daysLeft === 1 ? "day" : "days"}`;
  const [subject, lead] =
    args.day <= 1
      ? [
          `${Kids(args.childName)} book: your ${fee} preview fee comes off the price`,
          `Thank you for buying the preview of ${kids(args.childName)} personalized book. When you buy the book, the ${fee} you paid is taken off the price. You have ${left} left.`,
        ]
      : args.day < reminderDays[reminderDays.length - 1]!
        ? [
            `${left} left to use your ${fee} preview fee`,
            `${kids(args.childName)} personalized book is still waiting. You have ${left} left to buy it with your ${fee} preview fee taken off.`,
          ]
        : [
            `Only ${left} left to use your ${fee} preview fee`,
            `This is the last reminder: ${kids(args.childName)} personalized book can still be bought with your ${fee} preview fee taken off, but you have only ${left} left.`,
          ];
  const body = [
    "<p>Hi,</p>",
    `<p>${escapeHtml(lead)}</p>`,
    `<p>It takes ₹${escapeHtml(plainAmount(args.softcoverOff))} off the softcover or ₹${escapeHtml(plainAmount(args.hardcoverOff))} off the hardcover, including the fee you paid, until ${escapeHtml(until)}.</p>`,
    renderButton(previewUrl(args.sessionId), "Buy the Book"),
    renderSignOff("Cheers,"),
    renderReminderFooterLine(
      "You are receiving this because you bought a story preview on Unilake.",
      "Stop these emails",
      args.stopUrl
    ),
  ].join("\n    ");
  return { subject: cleanSubject(subject), html: renderEmailShell(body) };
}

export function renderPreviewInvoiceEmail(args: {
  childName: string | null;
  invoiceNumber: string;
  fee: Prisma.Decimal;
  /** True for a tax invoice, false for a receipt without GSTIN. */
  taxed: boolean;
  /** The days this purchase was valid for; 30 when not given. */
  validDays?: number;
}): { subject: string; html: string } {
  const document = args.taxed ? "tax invoice" : "receipt";
  const body = [
    "<p>Hi,</p>",
    `<p>Attached is the ${document} for the preview fee of <strong>₹${escapeHtml(plainAmount(args.fee))}</strong> you paid for ${escapeHtml(kids(args.childName))} personalized book. We are sending it because the book was not bought within ${args.validDays ?? PAID_PREVIEW_VALID_DAYS} days.</p>`,
    `<p>Reference: ${escapeHtml(args.invoiceNumber)}</p>`,
    renderSignOff("Regards,"),
  ].join("\n    ");
  return {
    subject: cleanSubject(
      args.taxed ? "Your tax invoice for the preview fee" : "Your receipt for the preview fee"
    ),
    html: renderEmailShell(body),
  };
}

export async function notifyPreviewRefund(
  paidPreviewId: string,
  amount: string
): Promise<NotifyResult> {
  const row = await prisma.paidPreview.findUnique({
    where: { id: paidPreviewId },
    select: {
      notificationEmail: true,
      orderSession: { select: { notificationEmail: true, childName: true } },
    },
  });
  if (!row) return { sent: false, reason: "not_found" };
  const to = resolveRecipient(row.orderSession.notificationEmail, row.notificationEmail);
  if (!to) return { sent: false, reason: "no_recipient_email" };
  const body = [
    "<p>Hi,</p>",
    `<p>We have started a refund of <strong>${escapeHtml(amount)}</strong> for the preview of ${escapeHtml(kids(row.orderSession.childName))} personalized book.</p>`,
    "<p>The money goes back to the way you paid. It usually reaches your account in 5 to 7 working days.</p>",
    renderSignOff("Regards,"),
  ].join("\n    ");
  return safeSend(to, "Your refund is on its way", renderEmailShell(body));
}

/** To the team's own addresses, like the other team alerts: nothing about the customer. */
async function alertTeam(subject: string, rows: [string, string][]): Promise<void> {
  for (const to of config.teamAlertEmails ?? []) {
    await sendTeamEmail(to, subject, rows, {
      href: `${config.frontendUrl}/admin/orders`,
      label: "Open the admin panel",
    });
  }
}

export const notifyTeamPreviewPagesFailed = (paidPreviewId: string) =>
  alertTeam("Some pages of a paid preview failed", [["Preview purchase", paidPreviewId]]);

export const notifyTeamPreviewRefundStuck = (paidPreviewId: string, paymentId: string) =>
  alertTeam("A paid preview refund has not gone through", [
    ["Preview purchase", paidPreviewId],
    ["Payment", paymentId],
  ]);

/** The fee is received: what it gives and until when. Once per purchase. */
export async function notifyPreviewFeeReceived(paidPreviewId: string): Promise<NotifyResult> {
  const row = await prisma.paidPreview.findUnique({
    where: { id: paidPreviewId },
    select: {
      fee: true,
      softcoverAdjustment: true,
      hardcoverAdjustment: true,
      pageIds: true,
      expiresAt: true,
      receiptDocumentId: true,
      notificationEmail: true,
      orderSession: { select: { id: true, notificationEmail: true, childName: true } },
    },
  });
  if (!row?.expiresAt) return { sent: false, reason: "not_found" };
  const to = resolveRecipient(row.orderSession.notificationEmail, row.notificationEmail);
  if (!to) return { sent: false, reason: "no_recipient_email" };
  const until = row.expiresAt.toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata" });
  const body = [
    "<p>Hi,</p>",
    `<p>We received your preview fee of <strong>₹${escapeHtml(plainAmount(row.fee))}</strong>. You can now see ${row.pageIds.length} more pages of ${escapeHtml(kids(row.orderSession.childName))} personalized book. They appear as they are made.</p>`,
    `<p>When you buy the book, ₹${escapeHtml(plainAmount(row.softcoverAdjustment))} is taken off the softcover or ₹${escapeHtml(plainAmount(row.hardcoverAdjustment))} off the hardcover, including the fee you paid. This is valid until <strong>${escapeHtml(until)}</strong>.</p>`,
    // Only a purchase made with the new billing on has a receipt voucher; it comes in its own email, drawn after this one.
    ...(row.receiptDocumentId
      ? [
          `<p>Your receipt voucher for this payment is coming in a separate email, with the PDF attached. The offer is valid until <strong>${escapeHtml(until)}</strong>.</p>`,
        ]
      : []),
    renderButton(previewUrl(row.orderSession.id), "See the Pages"),
    renderSignOff("Cheers,"),
  ].join("\n    ");
  return safeSend(to, "We received your preview fee", renderEmailShell(body));
}

const BILLING_DOCUMENT_NAME: Record<string, string> = {
  BOS: "bill of supply",
  RV: "receipt voucher",
  INV: "tax invoice",
  RFV: "refund voucher",
  CN: "credit note",
};

/**
 * A billing document (receipt voucher, tax invoice, bill of supply, refund voucher or credit note) with its PDF
 * attached. The words say "paid preview" like the rest of the site; the printed document follows its approved
 * layout. Never throws; the caller decides what to do with a failed send.
 */
export async function notifyBillingDocument(
  documentId: string,
  pdf: Buffer
): Promise<NotifyResult> {
  const doc = await prisma.billingDocument.findUnique({
    where: { id: documentId },
    select: {
      docType: true,
      serial: true,
      grandTotal: true,
      pdfFilename: true,
      paidPreviewId: true,
      orderId: true,
      orderSessionId: true,
    },
  });
  if (!doc?.pdfFilename) return { sent: false, reason: "not_found" };
  const [preview, order, session] = await Promise.all([
    doc.paidPreviewId
      ? prisma.paidPreview.findUnique({
          where: { id: doc.paidPreviewId },
          select: { notificationEmail: true, expiresAt: true, validDays: true },
        })
      : doc.docType === "RV"
        ? // The voucher of a fee bought again after a refund carries no purchase id: the purchase points at it.
          prisma.paidPreview.findFirst({
            where: { receiptDocumentId: documentId },
            select: { notificationEmail: true, expiresAt: true, validDays: true },
          })
        : null,
    doc.orderId
      ? prisma.order.findUnique({
          where: { id: doc.orderId },
          select: { notificationEmail: true },
        })
      : null,
    doc.orderSessionId
      ? prisma.orderSession.findUnique({
          where: { id: doc.orderSessionId },
          select: { notificationEmail: true, childName: true },
        })
      : null,
  ]);
  const to = resolveRecipient(
    session?.notificationEmail,
    order?.notificationEmail ?? preview?.notificationEmail
  );
  if (!to) return { sent: false, reason: "no_recipient_email" };
  const name = BILLING_DOCUMENT_NAME[doc.docType] ?? "document";
  const book = `${kids(session?.childName ?? null)} personalized book`;
  const about =
    doc.docType === "BOS" || doc.docType === "CN"
      ? `for ${book}`
      : `for the paid preview of ${book}`;
  // What the buyer needs to know about the paid preview's time, in the words the site uses.
  const timing =
    doc.docType === "RV" && preview?.expiresAt
      ? `<p>The paid preview offer is valid until <strong>${escapeHtml(preview.expiresAt.toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata" }))}</strong>.</p>`
      : doc.docType === "INV"
        ? `<p>The book was not bought within ${preview?.validDays ?? PAID_PREVIEW_VALID_DAYS} days, so this tax invoice is issued for the paid preview fee, GST included.</p>`
        : "";
  const body = [
    "<p>Hi,</p>",
    `<p>Attached is the ${name} ${escapeHtml(about)}, for <strong>₹${escapeHtml(plainAmount(doc.grandTotal))}</strong>.</p>`,
    ...(timing ? [timing] : []),
    `<p>Reference: ${escapeHtml(doc.serial)}</p>`,
    renderSignOff("Regards,"),
  ].join("\n    ");
  return safeSend(
    to,
    `Your ${name}`,
    renderEmailShell(body),
    {
      attachments: [{ filename: doc.pdfFilename, content: pdf }],
      idempotencyKey: `billing-document-${documentId}`,
    }
  );
}
