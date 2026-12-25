import { booksMovedFrom, customerImages } from "./paidPreviewView.service.js";
import { hidesPage } from "../utils/paidPreview.js";
import { prisma } from "../lib/prisma.js";
import { NotFoundError, ForbiddenError, ConflictError } from "../utils/errors.js";
import { logger } from "../lib/logger.js";
import type { PublicOrderStatus } from "../utils/orderStatusMapping.js";
import type { ListAdminOrdersQueryInput } from "../validators/order.schema.js";
import type { Prisma } from "../generated/prisma/client.js";
import { ADDRESS_HISTORY_SELECT, getAddressEditState } from "./orderAddress.service.js";
import { AWAITING_CUSTOMER_PRINT } from "../config/reminders.js";
import { canRetryPdf } from "../utils/canRetryPdf.js";
import {
  cancelPlan,
  refundState,
  cancellationRefund,
  refundView,
  unrefundedAmount,
} from "../utils/refundState.js";
import {
  courierOutcomeForAdmin,
  deliveredAfterFailure,
  publicStatusOfOrder,
  toShipmentIssue,
} from "../utils/courierOutcome.js";
import { printPdfLink } from "./printPdf.service.js";
import { buildBillOfSupplyDownloadFilename } from "../utils/pdfFilename.js";
import { fromSmallestUnit } from "./refund.service.js";

/**
 * List all orders belonging to a user, most recent first.
 * Called from the customer-facing "My Orders" page.
 *
 * We return a curated shape - no razorpayPaymentId, no webhook internals,
 * no admin-only fields like shiprocketOrderId or awbNumber. Just what the
 * customer needs to see on the list card.
 */

/**
 * The generated cover for the customer's own order views, plus the page's
 * real pixel size so the card can draw it at its true shape (landscape or
 * portrait) instead of cropping it into a fixed frame.
 */
export type UserGeneratedCover = GeneratedCover & {
  /** Page 1's artwork size. Null only if the page has no artwork dimensions. */
  width: number | null;
  height: number | null;
};

/**
 * Generated covers for a batch of sessions, in ONE query - same rule as the
 * admin screens (pickGeneratedCover): the variant that was sent to print wins,
 * otherwise page 1's newest finished variant. Sessions with nothing generated
 * are simply absent from the map; the client falls back to the marketing
 * thumbnail.
 */
export async function getUserGeneratedCovers(
  sessionIds: string[]
): Promise<Map<string, UserGeneratedCover>> {
  const covers = new Map<string, UserGeneratedCover>();
  if (sessionIds.length === 0) return covers;

  const rows = await prisma.pageVersion.findMany({
    where: {
      orderSessionId: { in: sessionIds },
      page: { pageNumber: COVER_PAGE_NUMBER },
      status: "SD_READY",
    },
    select: {
      orderSessionId: true,
      variantIndex: true,
      isSelected: true,
      displayImageUrl: true,
      finalImageUrl: true,
      pageId: true,
      orderSession: {
        select: {
          order: { select: { status: true } },
          paidPreview: { select: { status: true, pageIds: true } },
          sessionPages: {
            where: { page: { pageNumber: COVER_PAGE_NUMBER } },
            select: { pageId: true, isPreviewPage: true },
          },
        },
      },
      page: { select: { artworkWidth: true, artworkHeight: true } },
    },
  });

  const rowsBySession = new Map<string, typeof rows>();
  const movedFrom = await booksMovedFrom(
    rows
      .filter((r) => r.orderSession.order?.status === "CANCELLED")
      .map((r) => r.orderSessionId)
  );
  for (const found of rows) {
    const { order, paidPreview, sessionPages } = found.orderSession;
    const free = !!sessionPages?.some((p) => p.pageId === found.pageId && p.isPreviewPage);
    const row = {
      ...found,
      ...customerImages(
        found,
        hidesPage(
          { pageId: found.pageId, isPreviewPage: free },
          order,
          paidPreview,
          movedFrom.has(found.orderSessionId)
        )
      ),
    };
    const existing = rowsBySession.get(row.orderSessionId);
    if (existing) {
      existing.push(row);
    } else {
      rowsBySession.set(row.orderSessionId, [row]);
    }
  }

  for (const [sessionId, sessionRows] of rowsBySession) {
    const cover = pickGeneratedCover(sessionRows);
    if (!cover) continue;

    // Every candidate is page 1 of the same comic, so any row's page carries
    // the right dimensions.
    const page = sessionRows[0]!.page;
    covers.set(sessionId, {
      ...cover,
      width: page.artworkWidth,
      height: page.artworkHeight,
    });
  }

  return covers;
}

export async function listUserOrders(userId: string) {
  const orders = await prisma.order.findMany({
    where: {
      orderSession: { userId },
      // Abandoned checkouts drop off the customer's list once their session's
      // expiry window has passed: an unpaid (CREATED) order whose session is past
      // expiresAt. Paid orders always show, however old.
      //
      // List-only, by decision - nothing is written. AWAITING_PAYMENT sessions
      // stay exempt from expiry (EXPIRY_EXEMPT_STATUSES), so a customer who
      // still pays through an old Razorpay window is processed normally by the
      // webhook and the order reappears here as paid. The detail endpoint and
      // the admin list are deliberately unfiltered.
      NOT: {
        status: "CREATED",
        orderSession: { expiresAt: { lt: new Date() } },
      },
    },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      status: true,
      amount: true,
      currency: true,
      coverType: true,
      createdAt: true,
      trackingStatus: true,
      // Automatic data deletion (feature 6): which files are gone.
      pdfDeletedAt: true,
      paidAfterDeletionAt: true,
      refundedAmount: true,
      razorpayPaymentId: true,
      refunds: { select: CUSTOMER_REFUND_SELECT },
      orderSession: {
        select: {
          id: true,
          photoDeletedAt: true,
          filesDeletedAt: true,
          comic: {
            select: { id: true, title: true, coverThumbnailUrls: true },
          },
        },
      },
    },
  });
  // A session whose files were deleted has no cover to show: the screen falls back to the placeholder.
  const covers = await getUserGeneratedCovers(
    orders
      .filter((order) => !order.orderSession.filesDeletedAt)
      .map((order) => order.orderSession.id)
  );

  // Newest first: an unpaid order followed earlier in the list by another order of the same
  // book is the one the customer started again from.
  const laterComics = new Set<string>();
  const startedAgain = new Set<string>();
  for (const order of orders) {
    const comicId = order.orderSession.comic.id;
    if (order.status === "CREATED" && laterComics.has(comicId)) startedAgain.add(order.id);
    if (order.status !== "CANCELLED") laterComics.add(comicId);
  }

  return orders.map((order) => ({
    id: order.id,
    sessionId: order.orderSession.id,
    comic: order.orderSession.comic,
    // Null when nothing is generated yet - the client shows the comic's
    // marketing thumbnail instead.
    generatedCover: covers.get(order.orderSession.id) ?? null,
    coverType: order.coverType,
    amount: order.amount.toString(),
    currency: order.currency,
    publicStatus: startedAgain.has(order.id)
      ? notPaid(publicStatusOfOrder(order))
      : publicStatusOfOrder(order),
    refund: customerRefund(order),
    cancellation: customerCancellation(order),
    // Set only when the courier cancelled, returned or lost the parcel.
    shipmentIssue: toShipmentIssue(order),
    trackingStatus: order.trackingStatus,
    createdAt: order.createdAt,
    photoDeleted: !!order.orderSession.photoDeletedAt,
    filesDeleted: !!order.orderSession.filesDeletedAt,
    pdfDeleted: !!order.pdfDeletedAt,
    paidAfterDeletion: !!order.paidAfterDeletionAt,
  }));
}

/** An older unpaid order reads "Not paid". The code stays, so it can still be paid. */
function notPaid<T extends { label: string }>(status: T): T {
  return { ...status, label: "Not paid" };
}

const CUSTOMER_REFUND_SELECT = {
  status: true,
  failureReason: true,
  closedAt: true,
  closedById: true,
  source: true,
} as const;

/**
 * Where the money of a cancelled, paid order stands, or null. The same words as the preview page
 * uses (session.service.ts). ⚠️ Shown by the frontend's order list and order page.
 */
function customerCancellation(
  order: Parameters<typeof cancellationRefund>[0] & {
    status: string;
    razorpayPaymentId: string | null;
  }
) {
  return order.status === "CANCELLED" && order.razorpayPaymentId
    ? { refund: cancellationRefund(order) }
    : null;
}

/** What the customer sees of a refund: the label and the total, or null. */
function customerRefund(order: {
  amount: Prisma.Decimal;
  refundedAmount?: Prisma.Decimal | null;
}) {
  const state = refundState(order);
  return state === "NONE" ? null : { state, amount: order.refundedAmount!.toFixed(2) };
}

/**
 * Get a single order by id, with ownership check.
 * Returns the customer-facing shape - includes shipping snapshot and PDF url
 * (needed for "Reprint" / "Download PDF"), excludes admin/gateway internals.
 */

export async function getUserOrder(orderId: string, userId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      refunds: { select: CUSTOMER_REFUND_SELECT },
      orderSession: {
        select: {
          id: true,
          userId: true,
          photoDeletedAt: true,
          filesDeletedAt: true,
          comic: {
            select: { id: true, title: true, coverThumbnailUrls: true },
          },
        },
      },
    },
  });

  if (!order) {
    throw new NotFoundError("Order not found");
  }

  if (order.orderSession.userId !== userId) {
    logger.warn(
      { orderId, userId, ownerUserId: order.orderSession.userId },
      "Ownership check failed on order fetch"
    );
    throw new ForbiddenError("You do not have permission to view this order");
  }

  const covers = await getUserGeneratedCovers(
    order.orderSession.filesDeletedAt ? [] : [order.orderSession.id]
  );
  // The same rule as the list: a newer order of this book means this unpaid one was left behind.
  const startedAgain =
    order.status === "CREATED" &&
    (await prisma.order.findFirst({
      where: {
        orderSession: { userId, comicId: order.orderSession.comic.id },
        createdAt: { gt: order.createdAt },
        status: { not: "CANCELLED" },
      },
      select: { id: true },
    })) !== null;

  return {
    id: order.id,
    sessionId: order.orderSession.id,
    comic: order.orderSession.comic,
    generatedCover: covers.get(order.orderSession.id) ?? null,
    coverType: order.coverType,
    amount: order.amount.toString(),
    currency: order.currency,
    // Coupon breakdown for "Total paid": null / "0" for orders without a coupon.
    couponCode: order.couponCode,
    discountAmount: order.discountAmount.toString(),
    listAmount: order.listAmount?.toString() ?? null,
    previewAdvance: order.previewAdvance?.toString() ?? "0",
    previewDiscount: order.previewDiscount?.toString() ?? "0",
    publicStatus: startedAgain
      ? notPaid(publicStatusOfOrder(order))
      : publicStatusOfOrder(order),
    refund: customerRefund(order),
    cancellation: customerCancellation(order),
    shipmentIssue: toShipmentIssue(order),
    shipping: {
      name: order.shippingName,
      line1: order.shippingLine1,
      line2: order.shippingLine2,
      city: order.shippingCity,
      state: order.shippingState,
      zip: order.shippingZip,
      country: order.shippingCountry,
      phone: order.shippingPhone,
    },
    // An expiring link, made for the owner checked above. A deleted PDF has none.
    ...(await printPdfLink(order)),
    trackingStatus: order.trackingStatus,
    courierName: order.courierName,
    awbNumber: order.awbNumber,
    // No link once the order is cancelled or the courier reports a problem with the parcel.
    trackingUrl:
      order.status === "CANCELLED" || toShipmentIssue(order) ? null : order.trackingUrl,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    photoDeleted: !!order.orderSession.photoDeletedAt,
    filesDeleted: !!order.orderSession.filesDeletedAt,
    pdfDeleted: !!order.pdfDeletedAt,
    paidAfterDeletion: !!order.paidAfterDeletionAt,
  };
}

// ============================================================
// USER TRACKING (Section 6)
// ============================================================
//
// Returns the customer's view of their order's shipment status.
// Deliberately narrow: only fields safe for user consumption.
//
// Raw `trackingStatus` (Shiprocket's inconsistent-casing text) is admin-only
// per the Aug 29 decision - do NOT add it here. Admin endpoints (Section 7)
// return it separately alongside the mapped status.
//
// Ownership: Order has no userId of its own; it lives on OrderSession.
// A null userId (anonymous session that never attached a login) also fails
// the ownership check - treated as "not yours" rather than "no owner."

export type UserOrderTracking = {
  status: PublicOrderStatus;
  courierName: string | null;
  shippedAt: Date | null;
  deliveredAt: Date | null;
  pickupScheduledDate: Date | null;
  trackingUpdatedAt: Date | null;
};

export async function getTrackingForUser(
  orderId: string,
  userId: string
): Promise<UserOrderTracking> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      status: true,
      trackingStatus: true,
      courierName: true,
      shippedAt: true,
      deliveredAt: true,
      pickupScheduledDate: true,
      trackingUpdatedAt: true,
      orderSession: {
        select: { userId: true },
      },
    },
  });

  if (!order) {
    throw new NotFoundError("Order not found");
  }

  if (!order.orderSession.userId || order.orderSession.userId !== userId) {
    throw new ForbiddenError("You do not have permission to view this order");
  }

  return {
    status: publicStatusOfOrder(order),
    courierName: order.courierName,
    shippedAt: order.shippedAt,
    deliveredAt: order.deliveredAt,
    pickupScheduledDate: order.pickupScheduledDate,
    trackingUpdatedAt: order.trackingUpdatedAt,
  };
}

// ============================================================
// GENERATED COVER (shared by the admin list + detail endpoints)
// ============================================================
//
// Both admin endpoints previously showed Comic.coverThumbnailUrls - the
// MARKETING thumbnail of the template, identical for every customer who
// ordered that comic. What an admin actually needs is the personalised page
// that this specific child's book opens on, which lives on PageVersion.

/**
 * Page 1 is the front cover of every comic. There is no isCover flag on Page -
 * the cover is positional - so this constant is the single place that encodes
 * it. Change it here and both endpoints follow.
 */
const COVER_PAGE_NUMBER = 1;

type CoverCandidate = {
  variantIndex: number;
  isSelected: boolean;
  displayImageUrl: string | null;
  finalImageUrl: string | null;
};

export type GeneratedCover = {
  imageUrl: string;
  variantIndex: number;
  isSelected: boolean;
};

/**
 * Picks which generated page-1 variant represents this order's cover.
 *
 * `isSelected` wins outright: sendToPrint writes it on exactly the variants
 * that went into the PDF, so for a CONFIRMED order it IS the printed cover.
 * Before send-to-print nothing is selected at all, so the newest variant is the
 * closest available truth - it is what the customer is looking at in their own
 * preview, and what they are most likely to pick.
 *
 * Deliberately does NOT rely on the caller's ordering. The two call sites build
 * their candidate lists from different queries, and a positional assumption
 * here would silently pick the wrong variant if either query's orderBy changed.
 *
 * Returns null when nothing is generated yet - a legitimate state for an order
 * at CREATED, or one whose page-1 generation final-failed. Callers render a
 * placeholder rather than falling back to the template thumbnail, which would
 * look like a generated cover and mislead whoever is checking what shipped.
 */
function pickGeneratedCover(candidates: CoverCandidate[]): GeneratedCover | null {
  if (candidates.length === 0) return null;

  const chosen =
    candidates.find((c) => c.isSelected) ??
    candidates.reduce((best, c) => (c.variantIndex > best.variantIndex ? c : best));

  // displayImageUrl is the ~250KB webp derivative and is what a browser should
  // render. finalImageUrl (the 4–5MB print master) is only reached on rows
  // written before the derivative existed, or where building it failed -
  // buildAndUploadDisplayImage is best-effort by design and returns null rather
  // than failing the generation job.
  const imageUrl = chosen.displayImageUrl ?? chosen.finalImageUrl;
  if (!imageUrl) return null;

  return {
    imageUrl,
    variantIndex: chosen.variantIndex,
    isSelected: chosen.isSelected,
  };
}

// ============================================================
// ADMIN ORDER LIST (Section 7 - endpoint 1 of 8)
// ============================================================
//
// Paginated + searchable + filterable list of ALL orders for the admin
// panel. Row shape is deliberately narrow - enough to render the table
// row and decide which order to open. Full detail comes from the
// per-order endpoint (endpoint 2 of 8).
//
// Search is case-insensitive and matches across:
//   Order:         id, shippingName, notificationEmail, shippingPhone, awbNumber
//   OrderSession:  childName
//   Comic:         title
// The nested-relation OR clauses cost joins per search; acceptable at
// current scale, revisit in Section 8 if the admin table gets slow.

export async function listAdminOrders(filters: ListAdminOrdersQueryInput) {
  const where: Prisma.OrderWhereInput = {};

  if (filters.status !== undefined) {
    where.status = filters.status;
  }

  if (filters.sentToPrinter !== undefined) {
    where.sentToPrinterAt = filters.sentToPrinter === "sent" ? { not: null } : null;
  }

  if (filters.awaitingCustomerPrint !== undefined) {
    // The same rule reminder B uses (services/reminder.service.ts): the book is ready and the customer has not committed.
    where.AND = [
      { status: AWAITING_CUSTOMER_PRINT.orderStatus },
      { orderSession: { status: AWAITING_CUSTOMER_PRINT.sessionStatus } },
    ];
  }

  if (filters.search !== undefined) {
    const q = filters.search; // already trimmed + min-length checked in Zod
    where.OR = [
      { id: { contains: q, mode: "insensitive" } },
      { shippingName: { contains: q, mode: "insensitive" } },
      { notificationEmail: { contains: q, mode: "insensitive" } },
      { shippingPhone: { contains: q, mode: "insensitive" } },
      { awbNumber: { contains: q, mode: "insensitive" } },
      { orderSession: { childName: { contains: q, mode: "insensitive" } } },
      {
        orderSession: {
          comic: { title: { contains: q, mode: "insensitive" } },
        },
      },
    ];
  }

  const skip = (filters.page - 1) * filters.pageSize;
  const take = filters.pageSize;

  // Fire the two queries in parallel - count needs the same `where` as the list.
  const [orders, total] = await prisma.$transaction([
    prisma.order.findMany({
      where,
      skip,
      take,
      orderBy: { [filters.sortBy]: filters.sortOrder },
      select: {
        id: true,
        createdAt: true,
        shippingName: true,
        notificationEmail: true,
        shippingPhone: true,
        amount: true,
        couponCode: true,
        currency: true,
        status: true,
        trackingStatus: true,
        awbNumber: true,
        courierName: true,
        shippedAt: true,
        deliveredAt: true,
        sentToPrinterAt: true,
        pdfDeletedAt: true,
        paidAfterDeletionAt: true,
        refundedAmount: true,
        cancelRequestedAt: true,
        orderSession: {
          select: {
            // Needed to key the batched cover lookup below - not rendered.
            id: true,
            photoDeletedAt: true,
            filesDeletedAt: true,
            childName: true,
            comic: { select: { title: true } },
          },
        },
      },
    }),
    prisma.order.count({ where }),
  ]);

  // Generated covers, in ONE batched round trip.
  //
  // These cannot be nested into the row select above without Prisma issuing a
  // per-row subquery, so they are fetched separately and joined in memory. Cost
  // is one extra query per PAGE of results regardless of pageSize - deliberately
  // not an N+1. Bounded by pageSize × the per-page variant cap.
  //
  // Runs after the transaction because the session ids only exist once it has
  // resolved.
  // Sessions whose files were deleted (feature 6) have no cover: the screen shows its placeholder.
  const sessionIds = orders
    .filter((o) => !o.orderSession.filesDeletedAt)
    .map((o) => o.orderSession.id);

  const coverRows = sessionIds.length
    ? await prisma.pageVersion.findMany({
        where: {
          orderSessionId: { in: sessionIds },
          page: { pageNumber: COVER_PAGE_NUMBER },
          status: "SD_READY",
        },
        select: {
          orderSessionId: true,
          variantIndex: true,
          isSelected: true,
          displayImageUrl: true,
          finalImageUrl: true,
        },
      })
    : [];

  // Group by session so pickGeneratedCover sees one order's variants at a time.
  // Building the map once is O(n); filtering per row below would be O(n²).
  const candidatesBySession = new Map<string, CoverCandidate[]>();
  for (const row of coverRows) {
    const existing = candidatesBySession.get(row.orderSessionId);
    if (existing) {
      existing.push(row);
    } else {
      candidatesBySession.set(row.orderSessionId, [row]);
    }
  }

  // Payments received per order, in ONE query for the page. An order that is
  // still unpaid with a payment on it, or any order with two, needs someone to
  // check Razorpay (the customer paid on a payment that coupon changes replaced).
  const paymentCounts = orders.length
    ? await prisma.webhookEvent.groupBy({
        by: ["orderId"],
        where: {
          orderId: { in: orders.map((o) => o.id) },
          eventType: "payment.captured",
        },
        _count: { _all: true },
      })
    : [];
  const paymentsByOrder = new Map(
    paymentCounts.map((row) => [row.orderId, row._count._all])
  );

  const rows = orders.map((o) => ({
    id: o.id,
    createdAt: o.createdAt,
    customerName: o.shippingName,
    customerEmail: o.notificationEmail,
    customerPhone: o.shippingPhone,
    amount: o.amount.toString(),
    couponCode: o.couponCode,
    needsPaymentCheck:
      ((paymentsByOrder.get(o.id) ?? 0) >= 1 && o.status === "CREATED") ||
      (paymentsByOrder.get(o.id) ?? 0) >= 2,
    currency: o.currency,
    status: o.status,
    courierOutcome: courierOutcomeForAdmin(o),
    courierDelivered: deliveredAfterFailure(o),
    trackingStatus: o.trackingStatus,
    awbNumber: o.awbNumber,
    courierName: o.courierName,
    shippedAt: o.shippedAt,
    deliveredAt: o.deliveredAt,
    sentToPrinterAt: o.sentToPrinterAt,
    photoDeleted: !!o.orderSession.photoDeletedAt,
    filesDeleted: !!o.orderSession.filesDeletedAt,
    pdfDeleted: !!o.pdfDeletedAt,
    paidAfterDeletion: !!o.paidAfterDeletionAt,
    refundState: refundState(o),
    refundedAmount: o.refundedAmount?.toFixed(2) ?? "0.00",
    cancelPending: !!o.cancelRequestedAt && o.status !== "CANCELLED",
    childName: o.orderSession.childName,
    comicTitle: o.orderSession.comic.title,
    // Null when nothing is generated yet - the client renders a placeholder.
    coverImageUrl:
      pickGeneratedCover(candidatesBySession.get(o.orderSession.id) ?? [])
        ?.imageUrl ?? null,
  }));

  return {
    orders: rows,
    pagination: {
      page: filters.page,
      pageSize: filters.pageSize,
      total,
      totalPages: Math.ceil(total / filters.pageSize),
    },
  };
}

// ============================================================
// ADMIN ORDER DETAIL (Section 7 - endpoint 2 of 8)
// ============================================================
//
// Full-detail view for a single order. Everything the admin needs on
// one screen - customer + payment + shipping + shipment + webhook
// history - no separate calls required.
//
// Two decisions locked earlier this session:
//   1. Include attached User's name + email (from OrderSession.user).
//      Admin needs to distinguish "who paid" from "who receives" -
//      the shipping snapshot can differ (gift shipping).
//   2. WebhookEvent.payloadJson returned as-is, not trimmed. Admin
//      panel renders it collapsed; audit trail per Aug 29 decision.
//
// Returns raw trackingStatus alongside mapped publicStatus per the
// Aug 29 status-visibility split (admin sees both, user sees mapped).

/** The paid preview of an order: the credit it used or holds, else its own book's purchase. */
async function adminPaidPreview(order: {
  orderSessionId: string;
  paidPreviewId?: string | null;
  previewAdvance?: Prisma.Decimal;
  previewDiscount?: Prisma.Decimal;
}) {
  const preview = await prisma.paidPreview.findUnique({
    where: order.paidPreviewId
      ? { id: order.paidPreviewId }
      : { orderSessionId: order.orderSessionId },
    select: { id: true, fee: true, status: true },
  });
  if (!preview || preview.status === "PENDING") return null;
  return {
    id: preview.id,
    fee: preview.fee.toString(),
    advance: order.previewAdvance?.toString() ?? "0",
    discount: order.previewDiscount?.toString() ?? "0",
    refunded: preview.status === "REFUNDED",
  };
}

export async function getAdminOrderDetail(
  orderId: string,
  /** A sub-admin sees nothing of the new billing documents: a bill in the new numbering is left out. */
  forSubAdmin = false
) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      orderSession: {
        select: {
          id: true,
          status: true,
          updatedAt: true,
          photoDeletedAt: true,
          filesDeletedAt: true,
          childName: true,
          pronounKey: true,
          age: true,
          user: {
            select: { id: true, name: true, email: true },
          },
          comic: {
            select: { id: true, title: true, coverThumbnailUrls: true },
          },
          // Every finished page-1 variant for this session. Bounded by the
          // per-page variant cap (8 after payment), so this is a handful of
          // rows - pickGeneratedCover decides which one is the cover.
          pageVersions: {
            where: {
              page: { pageNumber: COVER_PAGE_NUMBER },
              status: "SD_READY",
            },
            select: {
              variantIndex: true,
              isSelected: true,
              displayImageUrl: true,
              finalImageUrl: true,
            },
          },
        },
      },
      webhookEvents: {
        orderBy: { processedAt: "desc" },
        select: {
          id: true,
          source: true,
          eventId: true,
          eventType: true,
          processedAt: true,
          payloadJson: true,
        },
      },
      refunds: { orderBy: { createdAt: "desc" } },
      // Every admin change of the delivery address, newest first.
      addressChanges: {
        orderBy: { seq: "desc" },
        select: ADDRESS_HISTORY_SELECT,
      },
    },
  });

  if (!order) {
    throw new NotFoundError("Order not found");
  }

  // Only an order whose coupon changed during checkout can have these.
  const replacedPaymentRefunds = order.supersededRazorpayOrderIds?.length
    ? await prisma.extraPaymentRefund.findMany({
        where: { orderId: order.id },
        orderBy: { createdAt: "asc" },
      })
    : [];

  // An order billed in the new numbering: its file name is the stored one. It is also said when the order was
  // cancelled but its Bill of Supply has no Credit Note yet, so the books are not left unmatched unseen.
  const billingBill = order.billNumber
    ? await prisma.billingDocument.findFirst({
        where: { docType: "BOS", orderId: order.id },
        select: {
          pdfFilename: true,
          status: true,
          linkedFrom: {
            where: { docType: "CN", status: "ISSUED" },
            select: { id: true },
          },
        },
      })
    : null;

  return {
    id: order.id,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,

    amount: order.amount.toString(),
    couponCode: order.couponCode,
    discountAmount: order.discountAmount.toString(),
    listAmount: order.listAmount?.toString() ?? null,
    paidPreview: await adminPaidPreview(order),
    currency: order.currency,
    countryCode: order.countryCode,
    coverType: order.coverType,

    status: order.status,
    courierOutcome: courierOutcomeForAdmin(order),
    courierDelivered: deliveredAfterFailure(order),
    publicStatus: publicStatusOfOrder(order),

    customer: {
      notificationEmail: order.notificationEmail,
      user: order.orderSession.user, // null if anonymous session never attached a login
    },

    shipping: {
      name: order.shippingName,
      line1: order.shippingLine1,
      line2: order.shippingLine2,
      city: order.shippingCity,
      state: order.shippingState,
      zip: order.shippingZip,
      country: order.shippingCountry,
      phone: order.shippingPhone,
    },

    payment: {
      razorpayOrderId: order.razorpayOrderId,
      razorpayPaymentId: order.razorpayPaymentId,
    },

    // Null on orders without one (non-INR, or paid before bills existed) -
    // the admin page only offers the download when this is set. fileName is the
    // same name the download streams under (the browser would otherwise use the
    // bill number alone, as Content-Disposition is not readable cross-origin);
    // the title is the one printed on the bill, as in billOfSupply.service.ts.
    bill: order.billNumber && !(forSubAdmin && billingBill)
      ? {
          billNumber: order.billNumber,
          billIssuedAt: order.billIssuedAt,
          fileName:
            billingBill?.pdfFilename ??
            buildBillOfSupplyDownloadFilename({
              billNumber: order.billNumber,
              childName: order.orderSession.childName,
              coverType: order.coverType,
              comicTitle: (order.billBookTitle ?? order.orderSession.comic.title).trim(),
              orderId: order.id,
            }),
          // Only on a bill in the new numbering: a cancelled order whose bill still needs its Credit Note.
          ...(billingBill && {
            creditNoteDue:
              order.status === "CANCELLED" &&
              billingBill.status === "ISSUED" &&
              billingBill.linkedFrom.length === 0,
          }),
        }
      : null,

    pdf: {
      pdfUrl: order.pdfUrl,
      // An expiring link. A deleted PDF has none, and the screen hides its button.
      ...(await printPdfLink(order)),
      pdfDeleted: !!order.pdfDeletedAt,
    },

    // Automatic data deletion (feature 6): which files are gone, and whether a payment arrived after that.
    deletion: {
      photoDeleted: !!order.orderSession.photoDeletedAt,
      filesDeleted: !!order.orderSession.filesDeletedAt,
      pdfDeleted: !!order.pdfDeletedAt,
      paidAfterDeletion: !!order.paidAfterDeletionAt,
    },

    shipment: {
      shiprocketOrderId: order.shiprocketOrderId,
      shiprocketShipmentId: order.shiprocketShipmentId,
      awbNumber: order.awbNumber,
      courierId: order.courierId,
      courierName: order.courierName,
      trackingStatus: order.trackingStatus, // raw - admin only
      trackingUrl: order.trackingUrl,
      trackingUpdatedAt: order.trackingUpdatedAt,
      isInternational: order.isInternational,
    },

    dimensions: {
      finalLength: order.finalLength,
      finalBreadth: order.finalBreadth,
      finalHeight: order.finalHeight,
      finalWeight: order.finalWeight,
    },

    timestamps: {
      awbGeneratedAt: order.awbGeneratedAt,
      labelGeneratedAt: order.labelGeneratedAt,
      pickupScheduledDate: order.pickupScheduledDate,
      pickupGeneratedAt: order.pickupGeneratedAt,
      shippedAt: order.shippedAt,
      deliveredAt: order.deliveredAt,
      sentToPrinterAt: order.sentToPrinterAt,
    },

    refund: {
      state: refundState(order),
      refundedAmount: order.refundedAmount?.toFixed(2) ?? "0.00",
      // Still open to a new refund: unconfirmed requests are already taken off.
      remaining: unrefundedAmount(order.amount, order.refunds ?? []).toFixed(2),
      history: (order.refunds ?? []).map(refundView),
    },
    cancellation: cancellationView(order),
    dispute: order.disputeId ? { id: order.disputeId, status: order.disputeStatus } : null,

    canMarkSentToPrinter: canMarkSentToPrinter(order),
    canRetryPdf: canRetryPdf(order),

    session: {
      id: order.orderSession.id,
      childName: order.orderSession.childName,
      pronounKey: order.orderSession.pronounKey,
      age: order.orderSession.age,
      comic: order.orderSession.comic,
    },

    // The personalised page this child's book opens on. Null until page 1 has
    // generated. `isSelected` tells the admin whether they are looking at the
    // cover that was actually printed or the customer's current best guess.
    generatedCover: order.orderSession.filesDeletedAt
      ? null
      : pickGeneratedCover(order.orderSession.pageVersions),

    webhookEvents: order.webhookEvents,

    // ⚠️ Read by the frontend's payment notice (app/types/order.ts).
    replacedPaymentRefunds: replacedPaymentRefunds.map((r) => ({
      id: r.id,
      closedAt: r.closedAt ?? null,
      razorpayPaymentId: r.razorpayPaymentId,
      amount: fromSmallestUnit(r.amount, r.currency).toFixed(2),
      currency: r.currency,
      status: r.status,
    })),

    // Delivery address edits: whether one is allowed now (and why not), and the
    // history with the sync state of each change.
    addressEditable: getAddressEditState(order),
    addressHistory: order.addressChanges,
  };
}

/** What the order page needs for its Cancel and Refund buttons. The services check again. */
function cancellationView(order: Parameters<typeof cancelPlan>[0] & {
  cancelRequestedAt: Date | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
  cancelledById: string | null;
  sentToPrinterAt: Date | null;
  courierCancelFailedAt?: Date | null;
}) {
  const plan = cancelPlan(order);
  // A reason on an order that is neither held nor cancelled: the courier refused to cancel.
  const refused =
    order.status !== "CANCELLED" && !order.cancelRequestedAt && !!order.cancelReason;
  return {
    action: plan.action,
    blockedReason: plan.action === "cancel" ? null : plan.reason,
    courier: plan.action === "cancel" ? plan.courier : null,
    releasesCoupon: plan.action === "cancel" && plan.releaseCoupon,
    needsPrinterConfirmation: plan.action === "cancel" && !!order.sentToPrinterAt,
    needsCourierConfirmation:
      plan.action === "cancel" &&
      (plan.courier === "panel" || (plan.courier === "api" && refused)),
    // Held by a cancellation that can no longer happen: the screen offers to remove the hold.
    holdToRemove:
      !!order.cancelRequestedAt && order.status !== "CANCELLED" && plan.action !== "cancel",
    // Cancelled, but the courier booking may still be live: the admin confirms once it is not.
    courierBookingLive: order.status === "CANCELLED" && !!order.courierCancelFailedAt,
    requestedAt: order.cancelRequestedAt,
    cancelledAt: order.cancelledAt,
    reason: refused ? null : order.cancelReason,
    cancelledById: refused ? null : order.cancelledById,
  };
}

// ============================================================
// SENT TO PRINTER (admin marks an order as handed to the printer)
// ============================================================
//
// ⚠️ The eligibility rule exists in two forms that must stay in step:
// this helper (the detail response's canMarkSentToPrinter) and the WHERE
// clause of the mark statement in setOrderSentToPrinter below.
// A print-ready PDF must exist (a non-empty path) and the order must not be cancelled.
function canMarkSentToPrinter(order: {
  pdfUrl: string | null;
  status: string;
  cancelRequestedAt?: Date | null;
}): boolean {
  return !!order.pdfUrl && order.status !== "CANCELLED" && !order.cancelRequestedAt;
}

// One atomic statement per action. Raw SQL on purpose: prisma.order.update
// would also write updatedAt from the client, and marking is bookkeeping that
// must not move it (updatedAt is a sort key and the order's "last real
// change"). RETURNING gives the answer from the same statement, so there is
// no second read to race with. The time is written as UTC explicitly (the column
// has no time zone, and Prisma writes UTC), so it does not depend on the
// connection's time zone. The first date is kept: a second mark changes nothing.
export async function setOrderSentToPrinter(
  orderId: string,
  sent: boolean,
  adminId: string
) {
  if (sent) {
    const marked = await prisma.$queryRaw<{ sentToPrinterAt: Date }[]>`
      UPDATE "orders" SET "sentToPrinterAt" = (now() AT TIME ZONE 'UTC')
      WHERE "id" = ${orderId}
        AND "sentToPrinterAt" IS NULL
        AND "pdfUrl" IS NOT NULL AND "pdfUrl" <> ''
        AND "status" <> 'CANCELLED'
        AND "cancelRequestedAt" IS NULL
      RETURNING "sentToPrinterAt"
    `;

    if (marked.length === 1) {
      logger.info(
        { orderId, action: "marked", adminId },
        "Order sent to printer"
      );
      return { id: orderId, sentToPrinterAt: marked[0]!.sentToPrinterAt };
    }

    // Nothing changed: report what the order is now.
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        sentToPrinterAt: true,
        pdfUrl: true,
        status: true,
        cancelRequestedAt: true,
      },
    });
    if (!order) {
      throw new NotFoundError("Order not found");
    }
    if (order.sentToPrinterAt === null && !canMarkSentToPrinter(order)) {
      throw new ConflictError(
        !order.pdfUrl
          ? "This order has no print-ready PDF yet"
          : "This order is cancelled"
      );
    }
    // Already marked: success, the first date is kept.
    return { id: order.id, sentToPrinterAt: order.sentToPrinterAt };
  }

  const cleared = await prisma.$queryRaw<{ id: string }[]>`
    UPDATE "orders" SET "sentToPrinterAt" = NULL
    WHERE "id" = ${orderId} AND "sentToPrinterAt" IS NOT NULL
    RETURNING "id"
  `;

  if (cleared.length === 1) {
    logger.info(
      { orderId, action: "unmarked", adminId },
      "Order sent to printer mark removed"
    );
    return { id: orderId, sentToPrinterAt: null };
  }

  // Nothing to clear: unknown order is a 404, an unmarked order is a success.
  const exists = await prisma.order.findUnique({
    where: { id: orderId },
    select: { id: true },
  });
  if (!exists) {
    throw new NotFoundError("Order not found");
  }
  return { id: orderId, sentToPrinterAt: null };
}
