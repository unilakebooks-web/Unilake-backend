// Cancellations and refunds that need a person, for the attention list and the overview.
// Reads only. Kept apart from orderAttention.service.ts: these are about money, and the screen
// gets them in their own field.

import type { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { ATTENTION_ROWS_PER_CATEGORY } from "../config/orderAttention.js";
import {
  CANCEL_RESUME_AFTER_MS,
  OPEN_DISPUTE_STATUSES,
  OUTSIDE_REFUND_LISTED_DAYS,
  REFUND_WAITING_MINUTES,
} from "../config/refunds.js";

export const REFUND_ATTENTION_KEYS = [
  "cancelUnfinished",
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
    case "refundMissing":
      // Cancelled and not fully paid back, or a refund failed lately; nothing is on its way.
      return {
        refundedAmount: { lt: prisma.order.fields.amount },
        refunds: { none: { status: { in: ["REQUESTED", "PENDING"] } } },
        OR: [
          { status: "CANCELLED", razorpayPaymentId: { not: null } },
          {
            refunds: { some: { status: "FAILED", updatedAt: { gt: recent } } },
          },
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

export async function countRefundAttention(
  now: Date = new Date()
): Promise<Record<RefundAttentionKey, number>> {
  const entries = await Promise.all(
    REFUND_ATTENTION_KEYS.map(
      async (key) =>
        [
          key,
          await prisma.order.count({ where: refundAttentionWhere(key, now) }),
        ] as const
    )
  );
  return Object.fromEntries(entries) as Record<RefundAttentionKey, number>;
}

export async function listRefundAttention(now: Date = new Date()) {
  return Promise.all(
    REFUND_ATTENTION_KEYS.map(async (key) => {
      const where = refundAttentionWhere(key, now);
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
