// Orders that are stuck and will not move without a person: the counts for the
// overview and the list for the orders page. Reads only; the buttons that move
// an order on are in orderRetry.service.ts.
import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { canRetryPdf } from "../utils/canRetryPdf.js";
import {
  ATTENTION_ROWS_PER_CATEGORY,
  GENERATION_STUCK_HOURS,
  PAID_NOT_STARTED_MINUTES,
  PRINT_STALLED_MINUTES,
} from "../config/orderAttention.js";

export type AttentionKey =
  | "paidNotStarted"
  | "bookFailed"
  | "generationStuck"
  | "pdfFailed"
  | "printStalled"
  | "latePayment"
  | "paidAfterDeletion";

export const ATTENTION_KEYS: AttentionKey[] = [
  "paidNotStarted",
  "bookFailed",
  "generationStuck",
  "pdfFailed",
  "printStalled",
  "latePayment",
  "paidAfterDeletion",
];

/**
 * The orders in a category. Courier and booking failures are not here: the
 * overview already counts those from the order status.
 *
 * Ages are read from `updatedAt`, which moves whenever the order or session is
 * written, so a threshold is "untouched for this long".
 */
export async function attentionWhere(
  key: AttentionKey,
  now: Date
): Promise<Prisma.OrderWhereInput> {
  const minutesAgo = (minutes: number) =>
    new Date(now.getTime() - minutes * 60 * 1000);

  switch (key) {
    case "paidNotStarted":
      // The same state the customer's own page re-runs
      // (services/paymentConfirmation.service.ts).
      return {
        status: "PAID",
        paidAfterDeletionAt: null,
        updatedAt: { lt: minutesAgo(PAID_NOT_STARTED_MINUTES) },
        orderSession: { status: { in: ["PAID", "AWAITING_PAYMENT"] } },
      };
    case "bookFailed":
      // Paid, but every paid page failed, or the session was left at the preview
      // stage. The order page's page restart repairs it (utils/pageRecovery.ts).
      // The second line is a book made again after a photo change whose new pages all failed: its order
      // stays GENERATED.
      return {
        OR: [
          {
            status: "PAID",
            paidAfterDeletionAt: null,
            orderSession: {
              status: { in: ["FAILED", "PREVIEW_READY", "GENERATING_PREVIEW"] },
            },
          },
          {
            status: "GENERATED",
            paidAfterDeletionAt: null,
            orderSession: { status: "FAILED", photoChangesUsed: { gt: 0 } },
          },
        ],
      };
    case "generationStuck":
      return {
        OR: [
          {
            status: "PAID",
            orderSession: {
              status: "GENERATING_PAID",
              updatedAt: { lt: minutesAgo(GENERATION_STUCK_HOURS * 60) },
            },
          },
          // Made again after a photo change: the order stays GENERATED.
          {
            status: "GENERATED",
            orderSession: {
              status: "GENERATING_PAID",
              photoChangesUsed: { gt: 0 },
              updatedAt: { lt: minutesAgo(GENERATION_STUCK_HOURS * 60) },
            },
          },
        ],
      };
    case "pdfFailed":
      return {
        status: { not: "CANCELLED" },
        orderSession: { status: "PDF_FAILED" },
      };
    case "printStalled":
      // CONFIRMED is included: it lasts only until the print job is picked up,
      // so an old one means the job was never queued or never ran.
      return {
        status: "CONFIRMED",
        orderSession: {
          status: { in: ["CONFIRMED", "COMPILING_PDF", "SHIPMENT_QUEUED"] },
          updatedAt: { lt: minutesAgo(PRINT_STALLED_MINUTES) },
        },
      };
    case "latePayment": {
      // The rule behind the order list's "check this payment" flag: money on an
      // order still unpaid, or more than one payment on one order.
      const twice = await prisma.webhookEvent.groupBy({
        by: ["orderId"],
        where: {
          source: "razorpay",
          eventType: "payment.captured",
          orderId: { not: null },
        },
        having: { orderId: { _count: { gt: 1 } } },
      });
      return {
        OR: [
          {
            status: "CREATED",
            webhookEvents: {
              some: { source: "razorpay", eventType: "payment.captured" },
            },
          },
          { id: { in: twice.flatMap((row) => row.orderId ?? []) } },
        ],
      };
    }
    case "paidAfterDeletion":
      return {
        status: { not: "CANCELLED" },
        paidAfterDeletionAt: { not: null },
      };
  }
}

/**
 * How many orders are in each category, for the overview. `stuckOrders` counts
 * each stuck order once, leaving out those the overview already counts as a
 * failed shipment or as awaiting dimensions, so the three can be added up.
 */
export async function countOrdersNeedingAttention(
  now: Date = new Date()
): Promise<Record<AttentionKey | "stuckOrders", number>> {
  const wheres: Prisma.OrderWhereInput[] = [];
  const entries = await Promise.all(
    ATTENTION_KEYS.map(async (key) => {
      const where = await attentionWhere(key, now);
      wheres.push(where);
      return [key, await prisma.order.count({ where })] as const;
    })
  );
  const stuckOrders = await prisma.order.count({
    where: {
      OR: wheres,
      NOT: [
        { status: "SHIPROCKET_FAILED" },
        { status: "READY_TO_SHIP", awbNumber: null },
      ],
    },
  });
  return { ...Object.fromEntries(entries), stuckOrders } as Record<
    AttentionKey | "stuckOrders",
    number
  >;
}

/**
 * The orders in each category, newest first so a new one is never cut off. No
 * names, addresses or contact details: the order page has those.
 */
export async function listOrdersNeedingAttention(now: Date = new Date()) {
  return Promise.all(
    ATTENTION_KEYS.map(async (key) => {
      const where = await attentionWhere(key, now);
      const [total, orders] = await Promise.all([
        prisma.order.count({ where }),
        prisma.order.findMany({
          where,
          take: ATTENTION_ROWS_PER_CATEGORY,
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            status: true,
            cancelRequestedAt: true,
            amount: true,
            currency: true,
            createdAt: true,
            orderSession: {
              select: {
                status: true,
                filesDeletedAt: true,
                updatedAt: true,
                comic: { select: { title: true } },
              },
            },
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
          currency: order.currency,
          createdAt: order.createdAt,
          comicTitle: order.orderSession.comic.title,
          canRetryPdf: canRetryPdf(order, now),
        })),
      };
    })
  );
}
