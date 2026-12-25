// Paid preview: the customer pays a fee to see more of the book. The fee is an advance on that
// book. The free preview is untouched; the extra pages are made after the fee is received and are
// shown like the free ones.

import { Prisma } from "../generated/prisma/client.js";
import type { PaidPreview } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { razorpay, toSmallestUnit } from "../lib/razorpay.js";
import { logger } from "../lib/logger.js";
import { config } from "../config/env.js";
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from "../utils/errors.js";
import { SAMPLE_REFUSAL_MESSAGE } from "../config/sample.js";
import {
  LAPSED_FEE_GST_RATE_BPS,
  LAPSED_FEE_SAC_CODE,
} from "../config/billing.js";
import { SELLER_GSTIN } from "../config/seller.js";
import { gstStateByCode } from "../config/gstStates.js";
import { isGstBillingEnabled } from "./billing/billingFlag.js";
import { issueReceiptVoucherInTx } from "./billing/previewDocuments.service.js";
import { finishBillingDocument } from "./billing/billingDocument.service.js";
import { runBillingStepInTx } from "./billing/billingSavepoint.js";
import { endOfIstDay } from "./billing/fyLabel.js";
import {
  DEFAULT_PAID_PREVIEW_SETTINGS,
  PAID_PREVIEW_COUNTRY,
  PAID_PREVIEW_CURRENCY,
  PAID_PREVIEW_SETTING_ID,
  PAID_PREVIEW_VALID_DAYS,
} from "../config/paidPreview.js";
import { DAY_MS } from "../config/reminders.js";
import {
  bookIsPaid,
  canReceivePreview,
  fillPlaceholders,
  feeRefundState,
  lowestPaidPages,
  pickPreviewPages,
  rebuyGuard,
  refundStartedAt,
} from "../utils/paidPreview.js";

export { feeRefundState };
import { paymentMadeAt, type PaymentFields } from "../utils/paymentMatch.js";
import { OPEN_DISPUTE_STATUSES } from "../config/refunds.js";
import { acquireSlot } from "../utils/keyedQueue.js";
import { claimShared } from "../utils/sharedThrottle.js";
import { reservationCutoff } from "../utils/couponPricing.js";
import {
  COUPON_TRANSACTION_OPTIONS,
  RESERVATION_WINDOW_MINUTES,
} from "../config/coupon.js";
import {
  assertFilesNotDeleted,
  assertNotExpired,
  attachUserToSession,
  enqueuePaidGenerationJobs,
  EXPIRY_EXEMPT_STATUSES,
} from "./session.service.js";
import {
  findMovableCredit,
  findUsableCredit,
  notDisputed,
  notHeld,
  previewPageProgress,
} from "./paidPreviewCredit.service.js";
import {
  refundExtraPreviewPayment,
  refundPreviewFee,
} from "./paidPreviewRefund.service.js";
import {
  notifyPreviewFeeReceived,
  notifyTeamPreviewPagesFailed,
} from "./notification.service.js";
import type { PaidPreviewSettingsInput } from "../validators/paidPreview.schema.js";
import {
  getPaidPreviewMoney,
  moneyPartOut,
  taxOfLapsedFee,
} from "./paidPreviewFinance.service.js";

/** Longest wait for Razorpay; the customer's page simply asks again. */
const RAZORPAY_TIMEOUT_MS = 8_000;

function withRazorpayTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Razorpay did not answer in time")),
      RAZORPAY_TIMEOUT_MS
    );
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** A repeat confirmation inside this time answers without asking Razorpay (on any server instance). */
const MIN_CONFIRM_INTERVAL_MS = 3_000;
const lastConfirm = new Map<string, number>();

// -- Settings -----------------------------------------------------------------

export async function getPaidPreviewSettings() {
  const row = await prisma.paidPreviewSetting.findUnique({
    where: { id: PAID_PREVIEW_SETTING_ID },
  });
  if (row) return row;
  const d = DEFAULT_PAID_PREVIEW_SETTINGS;
  return {
    ...d,
    id: PAID_PREVIEW_SETTING_ID,
    fee: new Prisma.Decimal(d.fee),
    softcoverAdjustment: new Prisma.Decimal(d.softcoverAdjustment),
    hardcoverAdjustment: new Prisma.Decimal(d.hardcoverAdjustment),
    gstRatePercent: new Prisma.Decimal(
      d.gstRatePercent
    ) as Prisma.Decimal | null,
    updatedAt: new Date(0),
  };
}

type Settings = Awaited<ReturnType<typeof getPaidPreviewSettings>>;

const moneySettings = (s: Settings) => ({
  enabled: s.enabled,
  fee: s.fee.toString(),
  softcoverAdjustment: s.softcoverAdjustment.toString(),
  hardcoverAdjustment: s.hardcoverAdjustment.toString(),
  previewPercent: s.previewPercent,
});

export async function getPublicPaidPreviewSettings() {
  const s = await getPaidPreviewSettings();
  const fill = (text: string) =>
    fillPlaceholders(text, { ...s, days: s.validDays });
  return {
    ...moneySettings(s),
    validDays: s.validDays,
    heading: fill(s.heading),
    description: fill(s.description),
    buttonLabel: fill(s.buttonLabel),
    termsText: fill(s.termsText),
    // Whether the new billing is on, so the screens show the state picker only then. Read with the offer, so
    // a switch change shows when the kept answer runs out (30 seconds, nothing stale is kept for this one).
    gstBillingEnabled: await isGstBillingEnabled(),
  };
}

const adminView = (s: Settings, gstBillingEnabled: boolean) => ({
  ...moneySettings(s),
  validDays: s.validDays,
  heading: s.heading,
  description: s.description,
  buttonLabel: s.buttonLabel,
  termsText: s.termsText,
  gstin: s.gstin,
  sacCode: s.sacCode,
  gstRatePercent: s.gstRatePercent?.toString() ?? null,
  gstBillingEnabled,
  // With the new billing on, the Tax Invoice always uses the fixed SAC code (998391) and 18% GST, and the
  // seller details are fixed too: the SAC code, GST rate and GSTIN above are then not read, so the form shows
  // them locked. They only apply to the old invoice, which is used while the switch is off.
  taxFixedByBilling: gstBillingEnabled,
});

export async function getAdminPaidPreviewSettings() {
  return adminView(await getPaidPreviewSettings(), await isGstBillingEnabled());
}

export async function updatePaidPreviewSettings(
  input: PaidPreviewSettingsInput
) {
  const row = await prisma.paidPreviewSetting.upsert({
    where: { id: PAID_PREVIEW_SETTING_ID },
    create: {
      id: PAID_PREVIEW_SETTING_ID,
      // A tax field left out of the first save starts at its default; a cleared one stays cleared.
      gstin: DEFAULT_PAID_PREVIEW_SETTINGS.gstin,
      sacCode: DEFAULT_PAID_PREVIEW_SETTINGS.sacCode,
      gstRatePercent: DEFAULT_PAID_PREVIEW_SETTINGS.gstRatePercent,
      ...input,
    },
    update: input,
  });
  return adminView(row, await isGstBillingEnabled());
}

// -- Buying -------------------------------------------------------------------

export async function checkoutPaidPreview(
  sessionId: string,
  userId: string,
  stateCode?: string
) {
  // One at a time per book, so a double click makes one Razorpay order.
  const release = await acquireSlot(`paid-preview:${sessionId}`);
  try {
    return await startCheckout(sessionId, userId, stateCode);
  } finally {
    release();
  }
}

async function startCheckout(
  sessionId: string,
  userId: string,
  stateCode?: string
) {
  const settings = await getPaidPreviewSettings();
  if (!settings.enabled)
    throw new ConflictError("The paid preview is not available right now.");
  // With the new billing on, the state the book is bought in decides the tax of the documents, so it is
  // always asked for and never guessed. With it off nothing is asked and nothing changes.
  const place = (await isGstBillingEnabled())
    ? gstStateByCode(stateCode ?? "")
    : undefined;
  if (place === null) {
    throw new ValidationError("Choose your state to continue.");
  }

  let session = await loadForCheckout(sessionId);
  if (session.isSample) throw new ConflictError(SAMPLE_REFUSAL_MESSAGE);
  if (session.userId === null) {
    await attachUserToSession(sessionId, userId);
    session = await loadForCheckout(sessionId);
  }
  if (session.userId !== userId) {
    throw new ForbiddenError("This book belongs to another account.");
  }
  await assertNotExpired(session);
  assertFilesNotDeleted(session, session.order);
  if (session.order && session.order.status !== "CREATED") {
    throw new ConflictError("This book is already paid for.");
  }
  if (
    session.status !== "PREVIEW_READY" &&
    session.status !== "AWAITING_PAYMENT"
  ) {
    throw new ConflictError("Wait for the free preview to finish first.");
  }
  if (
    session.shippingCountry &&
    session.shippingCountry !== PAID_PREVIEW_COUNTRY
  ) {
    throw new ConflictError(
      "The paid preview is available for delivery in India only."
    );
  }
  const store = await prisma.siteSetting.findUnique({
    where: { id: "singleton" },
    select: { acceptingOrders: true },
  });
  if (store && !store.acceptingOrders) {
    throw new ConflictError("We're not accepting orders right now.");
  }

  let existing = await prisma.paidPreview.findUnique({
    where: { orderSessionId: sessionId },
  });
  if (existing?.status === "PENDING") {
    // Paid a moment ago and not yet recorded: record it instead of asking for money twice.
    if (await applyCapturedAtRazorpay(existing)) {
      existing = await prisma.paidPreview.findUnique({
        where: { orderSessionId: sessionId },
      });
    }
  }
  // A fee that was given back and is paid out in full can be bought again; any other end cannot.
  const buyAgain = existing?.status === "REFUNDED" && (await canBuyAgain(existing));
  if (existing && existing.status !== "PENDING" && !buyAgain) {
    throw new ConflictError(
      existing.status === "PAID" || existing.status === "APPLIED"
        ? "You have already bought the preview of this book."
        : existing.status === "REFUNDED" && existing.disputeStatus !== "lost"
          ? "The refund of your earlier preview fee is not finished yet. You can buy the preview again once it is."
          : "The preview of this book cannot be bought again."
    );
  }
  if (await findUsableCredit(session)) {
    throw new ConflictError(
      "You already have a preview credit for this book. It comes off the price when you buy it."
    );
  }

  const pageIds = pickPreviewPages(
    session.sessionPages.map((p) => ({
      pageId: p.pageId,
      pageNumber: p.page.pageNumber,
      isPreviewPage: p.isPreviewPage,
    })),
    settings.previewPercent
  );
  if (pageIds.length === 0) {
    throw new ConflictError(
      "The free preview of this book already shows these pages."
    );
  }

  const amount = toSmallestUnit(settings.fee.toNumber(), PAID_PREVIEW_CURRENCY);
  // The Razorpay order of a purchase that was paid and refunded is used up: always a new one.
  let razorpayOrderId =
    !buyAgain && existing?.fee.equals(settings.fee)
      ? existing.razorpayOrderId
      : null;
  if (!razorpayOrderId) {
    try {
      const created = await razorpay.orders.create({
        amount,
        currency: PAID_PREVIEW_CURRENCY,
        receipt: `preview_${sessionId.slice(0, 30)}`,
        notes: {
          sessionId,
          comicId: session.comicId,
          userId,
          purpose: "paid_preview",
        },
      });
      razorpayOrderId = created.id;
    } catch (error: any) {
      logger.error(
        { sessionId, err: error?.error || error?.message || error },
        "Razorpay order creation failed for a paid preview"
      );
      throw new Error(
        "Payment gateway is temporarily unavailable. Please try again."
      );
    }
  }

  // The values promised to this buyer.
  const values = {
    userId,
    comicId: session.comicId,
    fee: settings.fee,
    softcoverAdjustment: settings.softcoverAdjustment,
    hardcoverAdjustment: settings.hardcoverAdjustment,
    pageIds,
    razorpayOrderId,
    notificationEmail: session.notificationEmail,
    validDays: settings.validDays,
    // What the new documents will print, copied now like the fee so a later change cannot alter them.
    ...(place && {
      placeOfSupplyState: place.name,
      placeOfSupplyStateCode: place.code,
      snapSacCode: LAPSED_FEE_SAC_CODE,
      snapGstRateBps: LAPSED_FEE_GST_RATE_BPS,
      snapGstin: settings.gstin ?? SELLER_GSTIN,
    }),
  };
  if (!existing) {
    await prisma.paidPreview.create({
      data: { orderSessionId: sessionId, ...values },
    });
  } else if (buyAgain) {
    // The same row (one purchase per book) goes back to unpaid with a new Razorpay order. Its
    // refund rows stay as they were, and so does the payment id until the new payment replaces it,
    // so a late message about the old payment still finds its purchase.
    const reopened = await prisma.$transaction(async (tx) => {
      const { count } = await tx.paidPreview.updateMany({
        where: { id: existing.id, ...rebuyGuard },
        data: {
          ...values,
          status: "PENDING",
          // The old payment is written down too, so its refund is still known as a fee refund.
          supersededRazorpayOrderIds: {
            push: [
              existing.razorpayOrderId,
              ...(existing.razorpayPaymentId
                ? [`pay:${existing.razorpayPaymentId}`]
                : []),
            ],
          },
          paidAt: null,
          expiresAt: null,
          refundedAt: null,
          heldOrderId: null,
          heldAt: null,
          disputeId: null,
          disputeStatus: null,
          reminderDay: 0,
          staffAlertedAt: null,
          movedFromSessionId: null,
          movedAt: null,
          // The first payment's voucher is not this purchase's: the new payment gets its own.
          receiptDocumentId: null,
        },
      });
      if (count !== 1) return false;
      // Pages that failed the first time are made again; finished ones are kept.
      await tx.pageVersion.deleteMany({
        where: {
          orderSessionId: sessionId,
          pageId: { in: pageIds },
          status: "FAILED",
        },
      });
      return true;
    });
    if (!reopened) {
      throw new ConflictError(
        "This purchase changed. Reload the page and try again."
      );
    }
  } else {
    const { count } = await prisma.paidPreview.updateMany({
      where: {
        id: existing.id,
        status: "PENDING",
        razorpayOrderId: existing.razorpayOrderId,
      },
      data: {
        ...values,
        ...(razorpayOrderId !== existing.razorpayOrderId && {
          supersededRazorpayOrderIds: { push: existing.razorpayOrderId },
        }),
      },
    });
    if (count !== 1) {
      throw new ConflictError(
        "This purchase changed. Reload the page and try again."
      );
    }
  }
  return {
    razorpayOrderId,
    razorpayKeyId: config.razorpay.razorpayKeyId,
    amount,
    currency: PAID_PREVIEW_CURRENCY,
    notificationEmail: session.notificationEmail,
  };
}

async function canBuyAgain(existing: PaidPreview): Promise<boolean> {
  return (
    (await prisma.paidPreview.count({
      where: { id: existing.id, ...rebuyGuard },
    })) === 1
  );
}

async function loadForCheckout(sessionId: string) {
  const session = await prisma.orderSession.findUnique({
    where: { id: sessionId },
    include: {
      order: { select: { status: true } },
      sessionPages: {
        select: {
          pageId: true,
          isPreviewPage: true,
          page: { select: { pageNumber: true } },
        },
      },
    },
  });
  if (!session) throw new NotFoundError("Session not found");
  return session;
}

// -- Moving to another book ---------------------------------------------------

/**
 * Shows the extra pages of an unused purchase on another book of the same comic (a new photo), with
 * no second fee. Once per purchase. The book it leaves shows those pages as locked again.
 */
export async function movePaidPreview(sessionId: string, userId: string) {
  // The same queue as checkout: a fee is not asked for while the pages are being moved here.
  const release = await acquireSlot(`paid-preview:${sessionId}`);
  try {
    return await moveToSession(sessionId, userId);
  } finally {
    release();
  }
}

async function moveToSession(sessionId: string, userId: string) {
  const session = await loadForCheckout(sessionId);
  if (session.userId !== userId) {
    throw new ForbiddenError("This book belongs to another account.");
  }
  await assertNotExpired(session);
  const unavailable = new ConflictError(
    "The extra pages cannot be moved to this book. Reload the page and try again."
  );
  if (!canReceivePreview(session)) throw unavailable;
  // An unpaid attempt to buy the preview of this book, if there is one.
  const attempt = await prisma.paidPreview.findUnique({
    where: { orderSessionId: sessionId },
  });
  if (attempt && attempt.status !== "PENDING") throw unavailable;
  const credit = await findMovableCredit(session);
  if (!credit) throw unavailable;
  const pageIds = lowestPaidPages(
    session.sessionPages.map((p) => ({
      pageId: p.pageId,
      pageNumber: p.page.pageNumber,
      isPreviewPage: p.isPreviewPage,
    })),
    credit.pageIds.length
  );
  if (pageIds.length === 0) throw unavailable;

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    // The attempt changes places with the purchase, so a payment made on it late is still known.
    // Its refund rows, if any, may not be left without it: they wait on the moved purchase.
    const refunds = attempt
      ? await tx.paidPreviewRefund.findMany({
          where: { paidPreviewId: attempt.id },
          select: { id: true, updatedAt: true },
        })
      : [];
    const hand = async (paidPreviewId: string) => {
      for (const { id, updatedAt } of refunds) {
        await tx.paidPreviewRefund.update({
          where: { id },
          data: { paidPreviewId, updatedAt },
        });
      }
    };
    if (attempt) {
      await hand(credit.id);
      await tx.paidPreview.delete({
        where: { id: attempt.id, status: "PENDING" },
      });
    }
    const { count } = await tx.paidPreview.updateMany({
      where: {
        id: credit.id,
        orderSessionId: credit.orderSessionId,
        status: "PAID",
        movedAt: null,
        expiresAt: { gt: now },
        AND: [notDisputed, notHeld(now)],
      },
      data: {
        orderSessionId: sessionId,
        movedFromSessionId: credit.orderSessionId,
        movedAt: now,
        pageIds,
        staffAlertedAt: null,
        notificationEmail:
          session.notificationEmail ?? credit.notificationEmail,
      },
    });
    if (count !== 1) throw unavailable;
    if (attempt) {
      await tx.paidPreview.create({
        data: { ...attempt, orderSessionId: credit.orderSessionId },
      });
      await hand(attempt.id);
    }
    // Kept as long as the credit lasts, as at payment.
    await tx.orderSession.updateMany({
      where: { id: sessionId, expiresAt: { lt: credit.expiresAt! } },
      data: { expiresAt: credit.expiresAt! },
    });
  });
  logger.info(
    { paidPreviewId: credit.id, from: credit.orderSessionId, to: sessionId },
    "Paid preview moved to another book"
  );
  try {
    await queuePreviewPages({
      id: credit.id,
      orderSessionId: sessionId,
      pageIds,
    });
  } catch (err) {
    // The sweep queues them.
    logger.error(
      { err, paidPreviewId: credit.id },
      "Could not queue the pages of a moved preview"
    );
  }
  return { status: "PAID" as const };
}

// -- Payment ------------------------------------------------------------------

/** Asks Razorpay for a captured payment on the purchase's order and records it. */
export async function applyCapturedAtRazorpay(preview: PaidPreview): Promise<boolean> {
  let items;
  try {
    ({ items } = await withRazorpayTimeout(
      razorpay.orders.fetchPayments(preview.razorpayOrderId)
    ));
  } catch (err) {
    logger.error(
      { err, paidPreviewId: preview.id },
      "Could not ask Razorpay about a preview payment"
    );
    throw new AppError(
      "Payment gateway is temporarily unavailable. Please try again.",
      502,
      "PAYMENT_GATEWAY_UNAVAILABLE"
    );
  }
  const captured = (items ?? []).filter(
    (p) => p.status === "captured" && p.order_id === preview.razorpayOrderId
  );
  for (const payment of captured) {
    await applyPreviewPayment(
      preview.id,
      preview.razorpayOrderId,
      payment.id,
      payment
    );
  }
  return captured.length > 0;
}

export async function confirmPaidPreview(sessionId: string, userId: string) {
  const preview = await prisma.paidPreview.findUnique({
    where: { orderSessionId: sessionId },
  });
  if (!preview || preview.userId !== userId) {
    throw new NotFoundError("No preview purchase found for this book");
  }
  const now = Date.now();
  const dueHere =
    now - (lastConfirm.get(sessionId) ?? 0) >= MIN_CONFIRM_INTERVAL_MS;
  if (dueHere) {
    if (lastConfirm.size > 1_000) lastConfirm.clear();
    lastConfirm.set(sessionId, now);
  }
  // Also held in Redis so another server instance does not ask Razorpay in the same moment; the map alone applies
  // when Redis is not ready or does not answer.
  if (
    dueHere &&
    (await claimShared(`paid-preview-confirm:${sessionId}`, MIN_CONFIRM_INTERVAL_MS)) !== false
  ) {
    try {
      if (preview.status === "PENDING") await applyCapturedAtRazorpay(preview);
      else if (preview.status === "PAID") await queuePreviewPages(preview);
    } catch (err) {
      // The customer's page asks again.
      logger.error(
        { err, paidPreviewId: preview.id },
        "Preview payment confirmation failed"
      );
    }
  }
  const latest = await prisma.paidPreview.findUniqueOrThrow({
    where: { id: preview.id },
    select: { status: true },
  });
  return { status: latest.status };
}

/** A captured payment on a Razorpay order of a preview purchase. False when it is not one. */
export async function handlePreviewPayment(
  razorpayOrderId: string,
  razorpayPaymentId: string,
  payment: PaymentFields
): Promise<boolean> {
  const preview = await prisma.paidPreview.findFirst({
    where: {
      OR: [
        { razorpayOrderId },
        { supersededRazorpayOrderIds: { has: razorpayOrderId } },
      ],
    },
    select: { id: true },
  });
  if (!preview) return false;
  await applyPreviewPayment(
    preview.id,
    razorpayOrderId,
    razorpayPaymentId,
    payment
  );
  return true;
}

/**
 * Applies one captured payment to its purchase, or sends it back when it buys nothing: a second
 * payment, a replaced Razorpay order, a wrong amount, a book already paid for, or a preview that
 * had expired or been deleted before the money arrived. Safe to run again and from two places.
 */
export async function applyPreviewPayment(
  paidPreviewId: string,
  razorpayOrderId: string,
  razorpayPaymentId: string,
  payment: PaymentFields
): Promise<void> {
  const preview = await prisma.paidPreview.findUniqueOrThrow({
    where: { id: paidPreviewId },
    include: {
      orderSession: { include: { order: { select: { status: true } } } },
    },
  });
  if (preview.razorpayPaymentId === razorpayPaymentId) {
    // Recorded before: finish the pages if queueing them failed then.
    if (preview.status === "PAID") await queuePreviewPages(preview);
    return;
  }

  const session = preview.orderSession;
  const paidAt = paymentMadeAt(payment) ?? new Date();
  const reason =
    preview.status !== "PENDING"
      ? "already paid"
      : razorpayOrderId !== preview.razorpayOrderId
        ? "replaced payment order"
        : payment.currency !== PAID_PREVIEW_CURRENCY ||
            Number(payment.amount) !==
              toSmallestUnit(preview.fee.toNumber(), PAID_PREVIEW_CURRENCY) ||
            Number(payment.amount_refunded ?? 0) !== 0
          ? "wrong amount"
          : session.order && session.order.status !== "CREATED"
            ? "book already paid"
            : session.filesDeletedAt ||
                session.photoDeletedAt ||
                (session.expiresAt < paidAt &&
                  !EXPIRY_EXEMPT_STATUSES.includes(session.status))
              ? "preview expired"
              : null;

  if (reason) {
    logger.warn(
      { paidPreviewId, razorpayOrderId, razorpayPaymentId, reason },
      "Preview payment not applied"
    );
    await refundExtraPreviewPayment({
      paidPreviewId,
      razorpayOrderId,
      razorpayPaymentId,
      amount: payment.amount,
      currency: payment.currency,
    });
    return;
  }

  // With the new billing on, "valid till" is a whole India day: the last valid moment is 23:59:59 that evening.
  const gstBilling = await isGstBillingEnabled();
  const validUntil = new Date(
    paidAt.getTime() + (preview.validDays ?? PAID_PREVIEW_VALID_DAYS) * DAY_MS
  );
  const expiresAt = gstBilling ? endOfIstDay(validUntil) : validUntil;
  let receiptId = null as string | null;
  const applied = await prisma.$transaction(async (tx) => {
    const { count } = await tx.paidPreview.updateMany({
      where: { id: paidPreviewId, status: "PENDING", razorpayOrderId },
      data: { status: "PAID", razorpayPaymentId, paidAt, expiresAt },
    });
    if (count !== 1) return false;
    // The book, photo and pages are kept as long as the credit lasts.
    await tx.orderSession.updateMany({
      where: { id: session.id, expiresAt: { lt: expiresAt } },
      data: { expiresAt },
    });
    // Flipped by the expiry sweep between the payment and its arrival.
    await tx.orderSession.updateMany({
      where: { id: session.id, status: "FAILED", order: { is: null } },
      data: { status: "PREVIEW_READY" },
    });
    // The Receipt Voucher is made here, so it exists exactly when the payment is recorded and never twice.
    // In a savepoint: a failure of the voucher never stops the fee being recorded. The purchase is then recorded
    // as an old style one (no voucher, so none is promised in the email and the lapse takes the old invoice).
    if (gstBilling) {
      const receipt = await runBillingStepInTx(
        tx,
        { paidPreviewId, razorpayPaymentId },
        () =>
          issueReceiptVoucherInTx(tx, {
            paidPreviewId,
            razorpayPaymentId,
            paidAt,
            expiresAt,
          })
      );
      receiptId = receipt?.created ? receipt.id : null;
    }
    return true;
  }, gstBilling ? COUPON_TRANSACTION_OPTIONS : undefined);
  // Another call changed the purchase meanwhile: look at it again as it is now.
  if (!applied) {
    return applyPreviewPayment(
      paidPreviewId,
      razorpayOrderId,
      razorpayPaymentId,
      payment
    );
  }

  logger.info(
    { paidPreviewId, razorpayPaymentId },
    "Paid preview fee received"
  );
  // Once: only the call that recorded the payment gets here.
  notifyPreviewFeeReceived(paidPreviewId).catch((err) => {
    logger.error(
      { err, paidPreviewId },
      "notifyPreviewFeeReceived failed (swallowed)"
    );
  });
  // Draws, stores and emails the voucher; never throws, and the sweep finishes it if this is cut short.
  if (receiptId) void finishBillingDocument(receiptId);
  await queuePreviewPages(preview);
}

/**
 * Queues the pages of a purchase that have no result yet. Runs again safely: finished and failed
 * pages are left alone and a page already queued is not queued twice.
 */
export async function queuePreviewPages(
  preview: Pick<PaidPreview, "id" | "orderSessionId" | "pageIds">
): Promise<number> {
  const settled = await prisma.pageVersion.findMany({
    where: {
      orderSessionId: preview.orderSessionId,
      pageId: { in: preview.pageIds },
      status: { in: ["SD_READY", "FAILED"] },
    },
    select: { pageId: true },
  });
  const done = new Set(settled.map((row) => row.pageId));
  const pending = preview.pageIds.filter((id) => !done.has(id));
  if (pending.length === 0) return 0;
  return enqueuePaidGenerationJobs(preview.orderSessionId, pending);
}

// -- Generation outcome -------------------------------------------------------

/**
 * Called after a page gave up for good. When every extra page failed the fee is sent back; when
 * only some did the team is told once and the customer can retry.
 */
export async function settlePreviewPageFailures(
  orderSessionId: string
): Promise<void> {
  const preview = await prisma.paidPreview.findUnique({
    where: { orderSessionId },
    include: {
      orderSession: { select: { order: { select: { status: true } } } },
    },
  });
  if (
    !preview ||
    preview.status !== "PAID" ||
    bookIsPaid(preview.orderSession.order)
  )
    return;
  const versions = await prisma.pageVersion.findMany({
    where: { orderSessionId, pageId: { in: preview.pageIds } },
    select: { pageId: true, status: true },
  });
  if (versions.some((v) => v.status !== "SD_READY" && v.status !== "FAILED"))
    return;
  if (preview.pageIds.some((id) => !versions.some((v) => v.pageId === id)))
    return;

  let noneReceived = !versions.some((v) => v.status === "SD_READY");
  // A moved purchase may have been seen on the book it came from: then the fee is not sent back.
  if (noneReceived && preview.movedAt) {
    const { made, queued } = await previewPageProgress(preview);
    if (made === 0 && queued > 0) return;
    noneReceived = made === 0;
  }
  if (noneReceived) {
    logger.error(
      { paidPreviewId: preview.id },
      "Every paid preview page failed, refunding the fee"
    );
    await refundPreviewFee(preview.id);
    return;
  }
  if (!versions.some((v) => v.status === "FAILED")) {
    // Nothing is wrong, or a retry put it right: it leaves the needs-attention list.
    await prisma.paidPreview.updateMany({
      where: { id: preview.id, staffAlertedAt: { not: null } },
      data: { staffAlertedAt: null },
    });
    return;
  }
  const { count } = await prisma.paidPreview.updateMany({
    where: { id: preview.id, staffAlertedAt: null },
    data: { staffAlertedAt: new Date() },
  });
  if (count === 1) await notifyTeamPreviewPagesFailed(preview.id);
}

// -- The customer's list ------------------------------------------------------

/** The signed-in customer's own purchases, newest first. An unpaid attempt is not one. */
export async function listUserPaidPreviews(userId: string) {
  const rows = await prisma.paidPreview.findMany({
    where: { userId, status: { not: "PENDING" } },
    orderBy: [{ paidAt: "desc" }, { id: "desc" }],
    select: {
      id: true,
      orderSessionId: true,
      comicId: true,
      status: true,
      fee: true,
      paidAt: true,
      expiresAt: true,
      invoiceNumber: true,
      orderSession: { select: { comic: { select: { title: true } } } },
    },
  });
  return rows.map(({ orderSession, fee, ...row }) => ({
    ...row,
    comicTitle: orderSession.comic.title,
    fee: fee.toString(),
  }));
}

// -- Admin --------------------------------------------------------------------

/** Every purchase that was paid for, newest first. */
export async function listPaidPreviews({
  page,
  pageSize,
  status,
  search,
}: {
  page: number;
  pageSize: number;
  status?: "PAID" | "APPLIED" | "LAPSED" | "REFUNDED";
  search?: string;
}) {
  const where: Prisma.PaidPreviewWhereInput = {
    status: status ?? { not: "PENDING" },
  };
  if (search) {
    // The account holder by name or email, or the address the book's mail goes to. Matched in the
    // database over all purchases, with % and _ in the text taken literally.
    const pattern = `%${search.replace(/[\\%_]/g, "\\$&")}%`;
    const matches = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT p.id
      FROM paid_previews p
      LEFT JOIN "user" u ON u.id = p."userId"
      LEFT JOIN order_sessions s ON s.id = p."orderSessionId"
      WHERE u.name ILIKE ${pattern} ESCAPE '\\'
        OR u.email ILIKE ${pattern} ESCAPE '\\'
        OR p."notificationEmail" ILIKE ${pattern} ESCAPE '\\'
        OR s."notificationEmail" ILIKE ${pattern} ESCAPE '\\'
    `);
    where.id = { in: matches.map((m) => m.id) };
  }
  const [total, rows] = await Promise.all([
    prisma.paidPreview.count({ where }),
    prisma.paidPreview.findMany({
      where,
      orderBy: [{ paidAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: {
        refunds: { select: { status: true, razorpayPaymentId: true, createdAt: true, failureReason: true } },
        orderSession: {
          select: {
            childName: true,
            notificationEmail: true,
            comic: { select: { title: true } },
            order: { select: { id: true } },
          },
        },
      },
    }),
  ]);
  const users = await prisma.user.findMany({
    where: { id: { in: rows.map((r) => r.userId) } },
    select: { id: true, name: true, email: true },
  });
  const userById = new Map(users.map((u) => [u.id, u]));
  // A fee that lapsed under the new numbering has its Tax Invoice among the billing documents, not an old invoice number.
  const invoices = await prisma.billingDocument.findMany({
    where: {
      docType: "INV",
      status: "ISSUED",
      paidPreviewId: { in: rows.map((r) => r.id) },
    },
    select: { paidPreviewId: true, serial: true, cgst: true, sgst: true, igst: true },
  });
  const invoiceOf = new Map(invoices.map((i) => [i.paidPreviewId, i]));
  const heldAfter = reservationCutoff(new Date());
  const money = await getPaidPreviewMoney(null);
  return {
    // All time, same buckets as the overview.
    summary: {
      held: moneyPartOut(money.lifetime.held),
      used: moneyPartOut(money.lifetime.used),
      taxable: {
        ...moneyPartOut(money.lifetime.taxable),
        gst: money.lifetime.taxable.gst.toFixed(2),
      },
      refunded: moneyPartOut(money.lifetime.refunded),
      refundPending: moneyPartOut(money.lifetime.refundPending),
      lostDispute: moneyPartOut(money.lifetime.lostDispute),
      nextHeldUntil: money.nextHeldUntil,
    },
    entries: rows.map((row) => ({
      id: row.id,
      customerName: userById.get(row.userId)?.name ?? null,
      customerEmail:
        userById.get(row.userId)?.email ?? row.orderSession.notificationEmail,
      childName: row.orderSession.childName,
      comicTitle: row.orderSession.comic.title,
      fee: row.fee.toString(),
      status: row.status,
      paidAt: row.paidAt,
      expiresAt: row.expiresAt,
      refundedAt: row.refundedAt,
      // For a refunded fee: DONE (accepted by Razorpay), LOST_DISPUTE (taken back by the bank),
      // FAILED, or WAITING (asked for, not sent yet).
      feeRefund: row.status !== "REFUNDED" ? null : feeRefundState(row),
      // When the refund of this fee was asked for, for a "pending since" label.
      feeRefundAt:
        row.status === "REFUNDED"
          ? (() => {
              const own = row.refunds.find((r) => r.razorpayPaymentId === row.razorpayPaymentId);
              return own ? refundStartedAt(own) : row.refundedAt;
            })()
          : null,
      invoiceNumber: invoiceOf.get(row.id)?.serial ?? row.invoiceNumber,
      // The tax inside a lapsed fee, as on its invoice.
      invoiceGst:
        row.status !== "LAPSED"
          ? null
          : invoiceOf.has(row.id)
            ? (() => {
                const inv = invoiceOf.get(row.id)!;
                return inv.cgst.plus(inv.sgst).plus(inv.igst).toFixed(2);
              })()
            : taxOfLapsedFee(row).gst.toFixed(2),
      // The order that used the credit, otherwise the book's own order if it has one.
      orderId:
        (row.status === "APPLIED" ? row.heldOrderId : null) ??
        row.orderSession.order?.id ??
        null,
      refundable:
        row.status === "PAID" &&
        !(row.heldOrderId && row.heldAt && row.heldAt > heldAfter) &&
        !(
          row.disputeStatus && OPEN_DISPUTE_STATUSES.includes(row.disputeStatus)
        ),
    })),
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize),
    },
  };
}

export async function refundUnusedPreview(paidPreviewId: string) {
  const preview = await prisma.paidPreview.findUnique({
    where: { id: paidPreviewId },
  });
  if (!preview) throw new NotFoundError("Paid preview not found");
  if (preview.status !== "PAID") {
    throw new ConflictError("Only an unused preview fee can be refunded.");
  }
  if (
    preview.heldOrderId &&
    preview.heldAt &&
    preview.heldAt > reservationCutoff(new Date())
  ) {
    throw new ConflictError(
      `A book payment using this credit may be in progress. Try again in ${RESERVATION_WINDOW_MINUTES} minutes.`
    );
  }
  // Guarded again in the write: a checkout may have taken the hold since it was read.
  if (!(await refundPreviewFee(paidPreviewId, ["PAID"], notHeld(new Date())))) {
    throw new ConflictError("This preview fee changed, reload the page.");
  }
  return { id: paidPreviewId, status: "REFUNDED" as const };
}

/** Purchases that need a person: failed pages, or a refund that has not gone through. */
export async function listPaidPreviewAttention() {
  const rows = await prisma.paidPreview.findMany({
    where: {
      OR: [
        { status: "PAID", staffAlertedAt: { not: null } },
        {
          refunds: {
            some: {
              OR: [
                { status: "FAILED" },
                { status: "REQUESTED", failureReason: { not: null } },
              ],
            },
          },
        },
      ],
    },
    orderBy: { createdAt: "desc" },
    take: 50,
    select: {
      id: true,
      status: true,
      fee: true,
      paidAt: true,
      orderSessionId: true,
      orderSession: { select: { comic: { select: { title: true } } } },
    },
  });
  return rows.map(({ orderSession, fee, ...row }) => ({
    ...row,
    fee: fee.toString(),
    comicTitle: orderSession.comic.title,
  }));
}
