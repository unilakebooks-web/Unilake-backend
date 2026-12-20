// The preview credit on a book order. Database only, so checkout, the payment transaction and the
// session view can all use it. The credit belongs to (account, comic). It is held by one unpaid
// order at a time (the latest checkout takes it) and used by the first such order that is paid.

import { Prisma } from "../generated/prisma/client.js";
import type { CoverType } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { ConflictError } from "../utils/errors.js";
import { applyPreviewCredit } from "../utils/paidPreview.js";
import {
  PAID_PREVIEW_COUNTRY,
  PAID_PREVIEW_CURRENCY,
} from "../config/paidPreview.js";

type Owner = { id: string; userId: string | null; comicId: string };

/** The unused, unexpired credit usable on this session's book: its own purchase first. */
export async function findUsableCredit(session: Owner, now = new Date()) {
  if (!session.userId) return null;
  const rows = await prisma.paidPreview.findMany({
    where: {
      userId: session.userId,
      comicId: session.comicId,
      status: "PAID",
      expiresAt: { gt: now },
    },
    orderBy: { expiresAt: "asc" },
  });
  return rows.find((r) => r.orderSessionId === session.id) ?? rows[0] ?? null;
}

/** The credit worked out for one book price (after any coupon), or null when none applies. */
export async function creditForPrice(args: {
  session: Owner;
  price: Prisma.Decimal;
  currency: string;
  countryCode: string;
  coverType: CoverType;
}) {
  if (
    args.currency !== PAID_PREVIEW_CURRENCY ||
    args.countryCode !== PAID_PREVIEW_COUNTRY
  ) {
    return null;
  }
  const credit = await findUsableCredit(args.session);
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
  const credit = await findUsableCredit(session);
  if ((credit?.id ?? null) !== (order.paidPreviewId ?? null)) return true;
  if (credit && credit.heldOrderId !== order.id) {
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
    where: { id: paidPreviewId, status: "PAID", expiresAt: { gt: now } },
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
 * with is gone: the caller cancels the order and refunds it in the same transaction.
 */
export async function useCreditInTx(
  tx: Prisma.TransactionClient,
  paidPreviewId: string,
  orderId: string
): Promise<boolean> {
  const { count } = await tx.paidPreview.updateMany({
    where: { id: paidPreviewId, status: "PAID" },
    data: { status: "APPLIED", heldOrderId: orderId, heldAt: new Date() },
  });
  return count === 1;
}

/** An admin cancelled the order and keeps the fee: the credit can be used again. */
export async function returnUsedCreditInTx(
  tx: Prisma.TransactionClient,
  orderId: string
): Promise<void> {
  await tx.paidPreview.updateMany({
    where: { heldOrderId: orderId, status: "APPLIED" },
    data: { status: "PAID", heldOrderId: null, heldAt: null },
  });
}
