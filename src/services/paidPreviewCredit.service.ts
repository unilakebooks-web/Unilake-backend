// The preview credit on a book order. Database only, so checkout, the payment transaction and the
// session view can all use it. The credit belongs to (account, comic). It is held by one unpaid
// order at a time (the latest checkout takes it) and used by the first such order that is paid.

import { Prisma } from "../generated/prisma/client.js";
import type { CoverType } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { ConflictError } from "../utils/errors.js";
import { applyPreviewCredit } from "../utils/paidPreview.js";
import { reservationCutoff } from "../utils/couponPricing.js";
import {
  PAID_PREVIEW_COUNTRY,
  PAID_PREVIEW_CURRENCY,
  PAID_PREVIEW_VALID_DAYS,
} from "../config/paidPreview.js";
import { DAY_MS } from "../config/reminders.js";
import { OPEN_DISPUTE_STATUSES } from "../config/refunds.js";
import { isGstBillingEnabled } from "./billing/billingFlag.js";
import { endOfIstDay } from "./billing/fyLabel.js";

type Owner = { id: string; userId: string | null; comicId: string };

/** A purchase whose fee payment is in an open dispute can be neither used nor refunded. */
export const notDisputed: Prisma.PaidPreviewWhereInput = {
  OR: [
    { disputeStatus: null },
    { disputeStatus: { notIn: OPEN_DISPUTE_STATUSES } },
  ],
};

/** No book payment holding the credit can still be in progress. */
export const notHeld = (now: Date): Prisma.PaidPreviewWhereInput => ({
  OR: [{ heldAt: null }, { heldAt: { lte: reservationCutoff(now) } }],
});

/**
 * Unexpired, or expired moments ago while this order held it: a payment window opened before the
 * expiry is still honoured. With the new billing on, the offer ends at its valid till time and nothing
 * after it is honoured (useCreditInTx refuses the same), so a buyer is never shown a discount the payment
 * would then turn down.
 */
async function usableBy(
  orderId: string | undefined,
  now: Date,
  db?: Prisma.TransactionClient
): Promise<Prisma.PaidPreviewWhereInput> {
  const unexpired: Prisma.PaidPreviewWhereInput = { expiresAt: { gt: now } };
  if (!orderId || (await isGstBillingEnabled(db))) return unexpired;
  const cutoff = reservationCutoff(now);
  return {
    OR: [
      unexpired,
      {
        heldOrderId: orderId,
        heldAt: { gt: cutoff },
        expiresAt: { gt: cutoff },
      },
    ],
  };
}

/** The unused, unexpired credit usable on this session's book: its own purchase first. */
export async function findUsableCredit(
  session: Owner,
  now = new Date(),
  orderId?: string
) {
  if (!session.userId) return null;
  const rows = await prisma.paidPreview.findMany({
    where: {
      userId: session.userId,
      comicId: session.comicId,
      status: "PAID",
      AND: [notDisputed, await usableBy(orderId, now)],
    },
    orderBy: { expiresAt: "asc" },
  });
  return rows.find((r) => r.orderSessionId === session.id) ?? rows[0] ?? null;
}

/**
 * The unused purchase of another book of the same comic whose pages may still be moved to this
 * one. Once per purchase.
 */
export async function findMovableCredit(session: Owner, now = new Date()) {
  if (!session.userId) return null;
  return prisma.paidPreview.findFirst({
    where: {
      userId: session.userId,
      comicId: session.comicId,
      orderSessionId: { not: session.id },
      status: "PAID",
      movedAt: null,
      expiresAt: { gt: now },
      AND: [notDisputed, notHeld(now)],
    },
    orderBy: { expiresAt: "asc" },
    include: { orderSession: { select: { childName: true } } },
  });
}

/** A purchase with the name of the book it was bought on. */
export type CreditCandidate = Prisma.PaidPreviewGetPayload<{
  include: { orderSession: { select: { childName: true } } };
}>;

/**
 * Every unused, unexpired purchase of this account for this comic, in one read: the rows that
 * findUsableCredit and findMovableCredit would each choose from. The book view needs both answers
 * on every poll, and each read took a database connection of its own.
 */
export async function findCreditCandidates(
  session: Owner,
  now = new Date()
): Promise<CreditCandidate[]> {
  if (!session.userId) return [];
  return prisma.paidPreview.findMany({
    where: {
      userId: session.userId,
      comicId: session.comicId,
      status: "PAID",
      AND: [notDisputed, { expiresAt: { gt: now } }],
    },
    orderBy: { expiresAt: "asc" },
    relationLoadStrategy: "join",
    include: { orderSession: { select: { childName: true } } },
  });
}

/** The answer of findUsableCredit, worked out from findCreditCandidates. */
export function pickUsableCredit(
  candidates: CreditCandidate[],
  session: Owner
) {
  return (
    candidates.find((r) => r.orderSessionId === session.id) ??
    candidates[0] ??
    null
  );
}

/** The answer of findMovableCredit, worked out from findCreditCandidates. */
export function pickMovableCredit(
  candidates: CreditCandidate[],
  session: Owner,
  now = new Date()
) {
  const cutoff = reservationCutoff(now);
  return (
    candidates.find(
      (r) =>
        r.orderSessionId !== session.id &&
        r.movedAt === null &&
        (r.heldAt === null || r.heldAt <= cutoff)
    ) ?? null
  );
}

/**
 * How far the pages of a purchase got, on its book and, when it was moved, on the book it came
 * from: the buyer who saw them there has had what was paid for.
 */
export async function previewPageProgress(preview: {
  orderSessionId: string;
  movedFromSessionId: string | null;
  pageIds: string[];
}) {
  const where = {
    orderSessionId: {
      in: [preview.orderSessionId, preview.movedFromSessionId].filter(
        (id): id is string => !!id
      ),
    },
    pageId: { in: preview.pageIds },
  };
  const made = await prisma.pageVersion.count({
    where: { ...where, status: "SD_READY" },
  });
  const queued = await prisma.pageVersion.count({
    where: { ...where, status: { notIn: ["SD_READY", "FAILED"] } },
  });
  return { made, queued };
}

/** The credit worked out for one book price (after any coupon), or null when none applies. */
export async function creditForPrice(args: {
  session: Owner;
  price: Prisma.Decimal;
  currency: string;
  countryCode: string;
  coverType: CoverType;
  /** The unpaid order being repriced, when there is one. */
  orderId?: string;
}) {
  if (
    args.currency !== PAID_PREVIEW_CURRENCY ||
    args.countryCode !== PAID_PREVIEW_COUNTRY
  ) {
    return null;
  }
  const credit = await findUsableCredit(args.session, new Date(), args.orderId);
  if (!credit) return null;
  const off = applyPreviewCredit(args.price, credit, args.coverType);
  if (off.advance.lte(0)) return null;
  return { paidPreviewId: credit.id, ...off };
}

export type OrderCredit = NonNullable<
  Awaited<ReturnType<typeof creditForPrice>>
>;

/** The order columns of a credit, all cleared when there is none. */
export const creditColumns = (credit: OrderCredit | null) => ({
  previewAdvance: credit ? credit.advance : 0,
  previewDiscount: credit ? credit.discount : 0,
  paidPreviewId: credit ? credit.paidPreviewId : null,
});

/**
 * Whether the credit an unpaid order was priced with is no longer the one it should have. When it
 * still is, the order takes the hold again: the latest checkout holds the credit.
 */
export async function previewCreditChanged(
  order: {
    id: string;
    currency: string;
    countryCode: string;
    paidPreviewId?: string | null;
  },
  session: Owner
): Promise<boolean> {
  if (
    order.currency !== PAID_PREVIEW_CURRENCY ||
    order.countryCode !== PAID_PREVIEW_COUNTRY
  ) {
    return false;
  }
  const credit = await findUsableCredit(session, new Date(), order.id);
  if ((credit?.id ?? null) !== (order.paidPreviewId ?? null)) return true;
  // Also when it already holds it: the hold must cover the payment window opening now.
  if (credit) {
    await prisma.$transaction((tx) => holdCreditInTx(tx, credit.id, order.id));
  }
  return false;
}

/** Gives back whatever credit an unpaid order holds. */
export async function releaseHeldCredit(
  db: Prisma.TransactionClient,
  orderId: string
): Promise<void> {
  await db.paidPreview.updateMany({
    where: { heldOrderId: orderId, status: "PAID" },
    data: { heldOrderId: null, heldAt: null },
  });
}

/** Makes this order the holder, inside the transaction that writes its discounted amount. */
export async function holdCreditInTx(
  tx: Prisma.TransactionClient,
  paidPreviewId: string,
  orderId: string
): Promise<void> {
  await tx.paidPreview.updateMany({
    where: { heldOrderId: orderId, status: "PAID", id: { not: paidPreviewId } },
    data: { heldOrderId: null, heldAt: null },
  });
  const now = new Date();
  const { count } = await tx.paidPreview.updateMany({
    where: {
      id: paidPreviewId,
      status: "PAID",
      AND: [notDisputed, await usableBy(orderId, now, tx)],
    },
    data: { heldOrderId: orderId, heldAt: now },
  });
  if (count !== 1) {
    throw new ConflictError(
      "Your preview credit changed. Reload the page and try again."
    );
  }
}

/**
 * Called by the payment that flips the order to PAID. False when the credit the order was priced
 * with is gone: the caller cancels the order and refunds it in the same transaction. With the new billing
 * on, a payment made after the offer's valid till time does not get the credit (the fee is then invoiced
 * instead, never both); `paidAt` is the time of the payment, so a late message does not cost an early payer.
 */
export async function useCreditInTx(
  tx: Prisma.TransactionClient,
  paidPreviewId: string,
  orderId: string,
  paidAt?: Date
): Promise<boolean> {
  const endsAfter: Prisma.PaidPreviewWhereInput = (await isGstBillingEnabled(tx))
    ? { expiresAt: { gt: paidAt ?? new Date() } }
    : {};
  // An advance the team refunded with a Refund Voucher is gone, whatever the purchase still says.
  const purchase = await tx.paidPreview.findUnique({
    where: { id: paidPreviewId },
    select: { receiptDocumentId: true },
  });
  if (
    purchase?.receiptDocumentId &&
    (await tx.billingDocument.findFirst({
      where: {
        docType: "RFV",
        linkedDocumentId: purchase.receiptDocumentId,
        status: "ISSUED",
      },
      select: { id: true },
    }))
  ) {
    return false;
  }
  const { count } = await tx.paidPreview.updateMany({
    where: { id: paidPreviewId, status: "PAID", AND: [notDisputed, endsAfter] },
    data: { status: "APPLIED", heldOrderId: orderId, heldAt: new Date() },
  });
  return count === 1;
}

/**
 * An order is cancelled and the fee is kept: the credit can be used again, for at least the usual
 * number of days from now, so that an old one is not handed back already dead.
 */
export async function returnUsedCreditInTx(
  tx: Prisma.TransactionClient,
  orderId: string
): Promise<void> {
  // The days this purchase was bought with (the default for one made before they were saved).
  const held = await tx.paidPreview.findFirst({
    where: { heldOrderId: orderId, status: "APPLIED" },
    select: { validDays: true },
  });
  const days = new Date(
    Date.now() + (held?.validDays ?? PAID_PREVIEW_VALID_DAYS) * DAY_MS
  );
  // With the new billing on a valid till time is the end of an India day, as for a new purchase.
  const until = (await isGstBillingEnabled(tx)) ? endOfIstDay(days) : days;
  await tx.paidPreview.updateMany({
    where: {
      heldOrderId: orderId,
      status: "APPLIED",
      expiresAt: { lt: until },
    },
    data: { expiresAt: until },
  });
  await tx.paidPreview.updateMany({
    where: { heldOrderId: orderId, status: "APPLIED" },
    data: { status: "PAID", heldOrderId: null, heldAt: null },
  });
}
