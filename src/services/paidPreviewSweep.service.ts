// The scheduled work of the paid preview: reminders to buy the book, lapsing a credit after its
// days are over (the fee then gets its own invoice), and finishing whatever a failure left undone.

import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { sendEmail } from "../lib/email.js";
import { reservationCutoff } from "../utils/couponPricing.js";
import { isInsideSendWindow } from "../utils/reminderTime.js";
import { isPlaceholderAddress } from "../utils/emailAddress.js";
import { DAY_MS } from "../config/reminders.js";
import {
  MAX_PAID_PREVIEW_VALID_DAYS,
  PAID_PREVIEW_VALID_DAYS,
  previewReminderDays,
  PREVIEW_INVOICE_EMAIL_RETRY_DAYS,
  PREVIEW_SWEEP_BATCH,
} from "../config/paidPreview.js";
import { getReminderSettings } from "./reminderSettings.service.js";
import { buildUnsubscribeLinks } from "./emailOptOut.service.js";
import {
  renderPreviewInvoiceEmail,
  renderPreviewReminderEmail,
} from "./notification.service.js";
import {
  assignPreviewInvoiceNumber,
  buildPreviewInvoicePdf,
} from "./billOfSupply.service.js";
import {
  getPaidPreviewSettings,
  queuePreviewPages,
  settlePreviewPageFailures,
} from "./paidPreview.service.js";
import {
  notDisputed,
  previewPageProgress,
} from "./paidPreviewCredit.service.js";
import { OPEN_DISPUTE_STATUSES } from "../config/refunds.js";
import { refundPreviewFee } from "./paidPreviewRefund.service.js";
import { issueTaxInvoiceInTx } from "./billing/previewDocuments.service.js";
import {
  finishBillingDocument,
  settleBillingDocuments,
} from "./billing/billingDocument.service.js";
import { backfillRazorpayFees } from "./billing/razorpayFee.service.js";

const recipient = (...emails: (string | null | undefined)[]): string | null => {
  const email = emails.map((e) => e?.trim().toLowerCase()).find(Boolean);
  return email && !isPlaceholderAddress(email) ? email : null;
};

/**
 * Unused credits: finishes pages that were never queued, sends back the fee of a book that was
 * paid without it, and lapses those whose days are over.
 */
export async function sweepPaidPreviews(
  now = new Date(),
  /** Only for tests that run with a made up clock: the books to look at, every other purchase is left alone. */
  onlyOrderSessionIds?: string[]
): Promise<number> {
  let handled = 0;
  const open = await prisma.paidPreview.findMany({
    where: {
      status: "PAID",
      ...(onlyOrderSessionIds && { orderSessionId: { in: onlyOrderSessionIds } }),
    },
    include: { orderSession: { include: { order: true } } },
    orderBy: { expiresAt: "asc" },
  });
  let lapsed = 0;
  for (const preview of open) {
    try {
      const order = preview.orderSession.order;
      if (
        order &&
        order.status !== "CREATED" &&
        order.status !== "CANCELLED" &&
        !order.paidPreviewId
      ) {
        if (await refundPreviewFee(preview.id)) handled += 1;
        continue;
      }
      const unordered = !order || order.status === "CREATED";
      const gone =
        preview.orderSession.filesDeletedAt ||
        preview.orderSession.photoDeletedAt;
      if (preview.expiresAt! > now && unordered && !gone)
        await queuePreviewPages(preview);
      // Checked again here: the refund of all-failed pages must not depend on one worker run.
      await settlePreviewPageFailures(preview.orderSessionId);
      if (preview.expiresAt! > now) continue;
      if (
        preview.disputeStatus &&
        OPEN_DISPUTE_STATUSES.includes(preview.disputeStatus)
      )
        continue;
      if (lapsed >= PREVIEW_SWEEP_BATCH) continue;
      // A book payment holding the credit may still be in progress.
      if (
        preview.heldOrderId &&
        preview.heldAt &&
        preview.heldAt > reservationCutoff(now)
      )
        continue;
      // Nothing is invoiced to a customer who never got one of the pages: the fee goes back.
      const { made, queued } = await previewPageProgress(preview);
      if (made === 0) {
        // A page still on its way decides it in a later run.
        if (queued > 0) continue;
        if (await refundPreviewFee(preview.id)) handled += 1;
        continue;
      }
      if (await lapse(preview.id, preview.heldOrderId, preview.heldAt, now)) {
        lapsed += 1;
        handled += 1;
      }
    } catch (err) {
      logger.error(
        { err, paidPreviewId: preview.id },
        "Sweep could not handle a paid preview"
      );
    }
  }
  // The new billing documents: draws, stores and emails any a failure left behind. It runs whatever the switch
  // says, because a document that exists must always be finished. A purchase that has a voucher keeps the new
  // documents (its invoice, its book bill) even when the switch is turned off later.
  try {
    handled += await settleBillingDocuments(
      now,
      onlyOrderSessionIds &&
        (
          await prisma.billingDocument.findMany({
            where: { orderSessionId: { in: onlyOrderSessionIds } },
            select: { id: true },
          })
        ).map((doc) => doc.id)
    );
  } catch (err) {
    logger.error({ err }, "Sweep could not finish the billing documents");
  }
  handled += (await emailInvoices(now)) + (await sendReminders(now));
  // Razorpay's fee on the payments of the last 30 days that have none saved yet. Last, with its own time limit
  // (never throws), so it can never delay an invoice, a mail or a reminder.
  return handled + (await backfillRazorpayFees(now));
}

async function lapse(
  id: string,
  heldOrderId: string | null,
  heldAt: Date | null,
  now: Date
): Promise<boolean> {
  const settings = await getPaidPreviewSettings();
  let invoiceId = null as string | null;
  const done = await prisma.$transaction(async (tx) => {
    const { count } = await tx.paidPreview.updateMany({
      // The hold as it was read: a checkout resumed since then keeps the credit.
      where: {
        id,
        status: "PAID",
        expiresAt: { lte: now },
        heldOrderId,
        heldAt,
        AND: [notDisputed],
      },
      data: {
        status: "LAPSED",
        lapsedAt: now,
        heldOrderId: null,
        heldAt: null,
      },
    });
    if (count !== 1) return false;
    // The new Tax Invoice, dated on the day the offer ended. A purchase made before the new documents has no
    // Receipt Voucher: it keeps the old numbering and the old invoice below.
    const invoice = await issueTaxInvoiceInTx(tx, { paidPreviewId: id });
    if (invoice && "skipped" in invoice) {
      logger.warn(
        { paidPreviewId: id, refundSerial: invoice.refundSerial },
        "Paid preview lapsed after its Refund Voucher, no invoice is made for the refunded fee"
      );
      return true;
    }
    if (invoice) {
      invoiceId = invoice.created ? invoice.id : null;
      return true;
    }
    const { orderSession } = await tx.paidPreview.findUniqueOrThrow({
      where: { id },
      select: {
        orderSession: { select: { shippingName: true, shippingState: true } },
      },
    });
    const invoiceNumber = await assignPreviewInvoiceNumber(tx, now);
    // A cleared GSTIN or a zero rate gives a plain receipt.
    const taxed = !!(settings.gstin && settings.gstRatePercent?.gt(0));
    await tx.paidPreview.update({
      where: { id },
      data: {
        invoiceNumber,
        invoiceIssuedAt: now,
        invoiceGstin: taxed ? settings.gstin : null,
        invoiceSacCode: taxed ? settings.sacCode : null,
        invoiceGstRate: taxed ? settings.gstRatePercent : null,
        buyerName: orderSession.shippingName,
        buyerState: orderSession.shippingState,
      },
    });
    return true;
  });
  // Draws, stores and emails the invoice; never throws, and the next sweep finishes it if this is cut short.
  if (invoiceId) await finishBillingDocument(invoiceId);
  return done;
}

async function emailInvoices(now: Date): Promise<number> {
  const rows = await prisma.paidPreview.findMany({
    where: {
      status: "LAPSED",
      invoiceEmailedAt: null,
      invoiceNumber: { not: null },
      lapsedAt: {
        gt: new Date(now.getTime() - PREVIEW_INVOICE_EMAIL_RETRY_DAYS * DAY_MS),
      },
    },
    include: {
      orderSession: { select: { notificationEmail: true, childName: true } },
    },
    take: PREVIEW_SWEEP_BATCH,
  });
  let sent = 0;
  for (const row of rows) {
    const to = recipient(
      row.orderSession.notificationEmail,
      row.notificationEmail
    );
    if (!to) continue;
    const claim = await prisma.paidPreview.updateMany({
      where: { id: row.id, invoiceEmailedAt: null },
      data: { invoiceEmailedAt: now },
    });
    if (claim.count !== 1) continue;
    try {
      const { bytes, fileName } = await buildPreviewInvoicePdf(row.id);
      const mail = renderPreviewInvoiceEmail({
        childName: row.orderSession.childName,
        invoiceNumber: row.invoiceNumber!,
        fee: row.fee,
        taxed: !!row.invoiceGstin,
        validDays: row.validDays ?? PAID_PREVIEW_VALID_DAYS,
      });
      await sendEmail({
        to,
        ...mail,
        attachments: [{ filename: fileName, content: Buffer.from(bytes) }],
        idempotencyKey: `preview-invoice-${row.id}`,
      });
      sent += 1;
    } catch (err) {
      logger.error(
        { err, paidPreviewId: row.id },
        "Could not email a preview invoice"
      );
      await prisma.paidPreview.updateMany({
        where: { id: row.id },
        data: { invoiceEmailedAt: null },
      });
    }
  }
  return sent;
}

/**
 * Days 1, 7 and 25 after payment, inside the same daily sending hours as the other reminders. Only
 * the latest due day is sent, and only within two days of it, so an outage sends no backlog.
 */
async function sendReminders(now: Date): Promise<number> {
  const window = await getReminderSettings();
  if (!isInsideSendWindow(now, window.windowStartHour, window.windowEndHour))
    return 0;
  const rows = await prisma.paidPreview.findMany({
    where: {
      status: "PAID",
      AND: [notDisputed],
      expiresAt: { gt: now },
      paidAt: {
        lte: new Date(now.getTime() - DAY_MS),
      },
      // The last reminder day depends on the purchase's own days, worked out for each row below.
      reminderDay: { lt: MAX_PAID_PREVIEW_VALID_DAYS },
    },
    include: {
      orderSession: {
        select: {
          id: true,
          notificationEmail: true,
          childName: true,
          filesDeletedAt: true,
          photoDeletedAt: true,
          order: { select: { status: true } },
        },
      },
    },
    orderBy: { paidAt: "asc" },
  });
  let sent = 0;
  for (const row of rows) {
    if (sent >= PREVIEW_SWEEP_BATCH) break;
    const session = row.orderSession;
    if (session.filesDeletedAt || session.photoDeletedAt) continue;
    if (session.order && session.order.status !== "CREATED") continue;
    const age = (now.getTime() - row.paidAt!.getTime()) / DAY_MS;
    const validDays = row.validDays ?? PAID_PREVIEW_VALID_DAYS;
    const due = Math.max(
      0,
      ...previewReminderDays(validDays).filter((d) => d <= age)
    );
    if (due <= row.reminderDay || age - due >= 2) continue;
    const to = recipient(session.notificationEmail, row.notificationEmail);
    if (!to) continue;
    try {
      if (await prisma.emailOptOut.findFirst({ where: { email: to } }))
        continue;
      const claim = await prisma.paidPreview.updateMany({
        where: { id: row.id, status: "PAID", reminderDay: row.reminderDay },
        data: { reminderDay: due },
      });
      if (claim.count !== 1) continue;
      const links = await buildUnsubscribeLinks(to, "GLOBAL", null, true);
      const mail = renderPreviewReminderEmail({
        sessionId: session.id,
        childName: session.childName,
        keptUntil: row.expiresAt!,
        stopUrl: links.stopUrl,
        day: due,
        validDays,
        fee: row.fee,
        softcoverOff: row.softcoverAdjustment,
        hardcoverOff: row.hardcoverAdjustment,
      });
      await sendEmail({
        to,
        ...mail,
        headers: links.headers,
        idempotencyKey: `preview-reminder-${row.id}-${due}`,
      });
      sent += 1;
    } catch (err) {
      logger.error(
        { err, paidPreviewId: row.id },
        "Could not send a paid preview reminder"
      );
      await prisma.paidPreview.updateMany({
        where: { id: row.id, reminderDay: due },
        data: { reminderDay: row.reminderDay },
      });
    }
  }
  return sent;
}
