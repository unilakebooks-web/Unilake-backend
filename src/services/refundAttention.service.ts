// Cancellations and refunds that need a person, for the attention list and the overview.
// Reads only. Kept apart from orderAttention.service.ts: these are about money, and the screen
// gets them in their own field.

import type { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { ATTENTION_ROWS_PER_CATEGORY } from "../config/orderAttention.js";
import {
  CANCEL_RESUME_AFTER_MS,
  COURIER_BOOKING_LISTED_DAYS,
  MIN_INR_REFUND,
  OPEN_DISPUTE_STATUSES,
  OUTSIDE_REFUND_LISTED_DAYS,
  REFUND_WAITING_MINUTES,
} from "../config/refunds.js";

export const REFUND_ATTENTION_KEYS = [
  "cancelUnfinished",
  "courierBookingLive",
  "refundMissing",
  "refundWaiting",
  "outsideRefund",
  "disputeOpen",
] as const;

export type RefundAttentionKey = (typeof REFUND_ATTENTION_KEYS)[number];

export function refundAttentionWhere(
  key: RefundAttentionKey,
  now: Date
): Prisma.OrderWhereInput {
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const recent = ago(OUTSIDE_REFUND_LISTED_DAYS * 24 * 60 * 60 * 1000);

  switch (key) {
    case "cancelUnfinished":
      // Started and not finished, for example the courier never answered.
      return {
        status: { not: "CANCELLED" },
        cancelRequestedAt: { lt: ago(CANCEL_RESUME_AFTER_MS) },
      };
    case "courierBookingLive":
      // Cancelled here, but the courier booking could not be taken back.
      return {
        // Only once the order is cancelled: an unfinished cancellation has its own list.
        status: "CANCELLED",
        courierCancelFailedAt: {
          gt: ago(COURIER_BOOKING_LISTED_DAYS * 24 * 60 * 60 * 1000),
        },
      };
    case "refundMissing":
      // Cancelled and not fully paid back, or a refund failed; nothing is on its way. A failed
      // one stays until a later refund succeeds or an admin closes it.
      return {
        refundedAmount: { lt: prisma.order.fields.amount },
        refunds: { none: { status: { in: ["REQUESTED", "PENDING"] } } },
        OR: [
          {
            status: "CANCELLED",
            razorpayPaymentId: { not: null },
            NOT: { refunds: { some: { closedById: { not: null } } } },
          },
          { refunds: { some: { status: "FAILED", closedAt: null } } },
        ],
      };
    case "refundWaiting":
      return {
        refunds: {
          some: {
            status: "REQUESTED",
            createdAt: { lt: ago(REFUND_WAITING_MINUTES * 60 * 1000) },
          },
        },
      };
    case "outsideRefund":
      return {
        refunds: { some: { source: "RAZORPAY", createdAt: { gt: recent } } },
      };
    case "disputeOpen":
      return { disputeStatus: { in: OPEN_DISPUTE_STATUSES } };
  }
}

/** Orders with a refund of a replaced payment that failed, or has waited too long. */
async function replacedPaymentOrders(
  status: "REQUESTED" | "FAILED",
  now: Date
): Promise<string[]> {
  const rows = await prisma.extraPaymentRefund.findMany({
    where: {
      status,
      ...(status === "FAILED" && { closedById: null }),
      ...(status === "REQUESTED" && {
        createdAt: { lt: new Date(now.getTime() - REFUND_WAITING_MINUTES * 60 * 1000) },
      }),
    },
    select: { orderId: true },
  });
  return rows.map((row) => row.orderId);
}

const orAlso = (
  where: Prisma.OrderWhereInput,
  orderIds: string[]
): Prisma.OrderWhereInput =>
  orderIds.length === 0 ? where : { OR: [where, { id: { in: orderIds } }] };

/**
 * The filter above, without cancelled orders whose unrefunded rest is too small for Razorpay:
 * nobody can act on those. One with an open failed refund stays, so that it can be closed.
 */
async function actionableWhere(
  key: RefundAttentionKey,
  now: Date
): Promise<Prisma.OrderWhereInput> {
  const where = refundAttentionWhere(key, now);
  if (key === "refundWaiting") {
    return orAlso(where, await replacedPaymentOrders("REQUESTED", now));
  }
  if (key !== "refundMissing") return where;
  const tooSmall = await prisma.$queryRaw<{ id: string }[]>`
    SELECT o."id" FROM "orders" o
    WHERE o."status" = 'CANCELLED' AND o."currency" = 'INR'
      AND o."refundedAmount" < o."amount"
      AND o."amount" - o."refundedAmount" < ${MIN_INR_REFUND}
      AND NOT EXISTS (
        SELECT 1 FROM "order_refunds" r
        WHERE r."orderId" = o."id" AND r."status" = 'FAILED' AND r."closedAt" IS NULL
      )`;
  return orAlso(
    tooSmall.length === 0
      ? where
      : { ...where, id: { notIn: tooSmall.map((order) => order.id) } },
    await replacedPaymentOrders("FAILED", now)
  );
}

export async function countRefundAttention(
  now: Date = new Date()
): Promise<Record<RefundAttentionKey, number>> {
  const entries = await Promise.all(
    REFUND_ATTENTION_KEYS.map(
      async (key) =>
        [
          key,
          await prisma.order.count({ where: await actionableWhere(key, now) }),
        ] as const
    )
  );
  return Object.fromEntries(entries) as Record<RefundAttentionKey, number>;
}

export async function listRefundAttention(now: Date = new Date()) {
  return Promise.all(
    REFUND_ATTENTION_KEYS.map(async (key) => {
      const where = await actionableWhere(key, now);
      const [total, orders] = await Promise.all([
        prisma.order.count({ where }),
        prisma.order.findMany({
          where,
          take: ATTENTION_ROWS_PER_CATEGORY,
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            status: true,
            amount: true,
            refundedAmount: true,
            currency: true,
            createdAt: true,
            orderSession: { select: { comic: { select: { title: true } } } },
          },
        }),
      ]);
      return {
        key,
        total,
        orders: orders.map((order) => ({
          id: order.id,
          status: order.status,
          amount: order.amount.toString(),
          refundedAmount: order.refundedAmount.toString(),
          currency: order.currency,
          createdAt: order.createdAt,
          comicTitle: order.orderSession.comic.title,
        })),
      };
    })
  );
}
