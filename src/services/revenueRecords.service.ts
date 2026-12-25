// The records behind four figures of the admin overview, for the Revenue screen: book revenue, book
// refunds, paid preview revenue and paid preview refunds. Every list takes the same date window as
// the overview and ends in totals that are the overview's own figures:
//   book revenue      the Book sales tile        (paid orders by the day they were placed)
//   book refunds      the Refunded tile          (money given back on orders placed in the window)
//   preview revenue   Advance held, Used on books and Taxable fees
//   preview refunds   Refunded fees, Fee refunds not completed and Fees lost in a dispute
// The book totals are the same grouped query as the tiles' (same filter, same sums). The paid
// preview totals ARE the tiles: they come from getPaidPreviewMoney. Only the rows are new here.
// Money leaves as fixed-2 strings. Nothing is written.

import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { REVENUE_STATUSES, type StatsRange } from "../config/stats.js";
import {
  PREVIEW_REFUND_BUCKETS,
  PREVIEW_REVENUE_BUCKETS,
  type PreviewRefundBucket,
  type PreviewRevenueBucket,
} from "../config/revenueRecords.js";
import type { CustomRange } from "../utils/statsWindow.js";
import { resolveRange } from "./stats.service.js";
import {
  getPaidPreviewMoney,
  taxOfLapsedFee,
} from "./paidPreviewFinance.service.js";

type Page = { page: number; pageSize: number };

const money = (value: Prisma.Decimal | string | number | null | undefined) =>
  new Prisma.Decimal(value ?? 0).toFixed(2);

function pagination(total: number, { page, pageSize }: Page) {
  return { page, pageSize, total, totalPages: Math.ceil(total / pageSize) };
}

/** The window as the overview reads it. */
function windowOf(range: StatsRange, custom?: CustomRange) {
  const { since, until } = resolveRange(range, custom);
  return {
    since,
    until,
    echo: {
      range: custom ? ("custom" as const) : range,
      ...(custom && { from: custom.from, to: custom.to }),
    },
  };
}

// ============================================================
// BOOKS
// ============================================================

/**
 * Paid orders of the window that still stand, newest first. The filter is the Book sales tile's:
 * a revenue status, not refunded in full, placed in the window. A book bought with a paid preview
 * credit counts at its full value, so its net is the amount charged, less refunds, plus the fee.
 */
export async function listBookRevenue(
  range: StatsRange,
  custom: CustomRange | undefined,
  paging: Page
) {
  const { since, until, echo } = windowOf(range, custom);
  const where: Prisma.OrderWhereInput = {
    refundedAmount: { lt: prisma.order.fields.amount },
    status: { in: REVENUE_STATUSES },
    ...(since && { createdAt: { gte: since, ...(until && { lt: until }) } }),
  };

  const [groups, orders] = await Promise.all([
    prisma.order.groupBy({
      by: ["currency"],
      where,
      _sum: { amount: true, refundedAmount: true, previewAdvance: true },
      _count: true,
    }),
    prisma.order.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (paging.page - 1) * paging.pageSize,
      take: paging.pageSize,
      select: {
        id: true,
        createdAt: true,
        shippingName: true,
        amount: true,
        refundedAmount: true,
        previewAdvance: true,
        currency: true,
        status: true,
        orderSession: {
          select: { childName: true, comic: { select: { title: true } } },
        },
      },
    }),
  ]);

  const total = groups.reduce((sum, group) => sum + group._count, 0);
  return {
    kind: "book-revenue" as const,
    ...echo,
    totals: groups.map((group) => ({
      key: "bookSales",
      currency: group.currency,
      count: group._count,
      amount: money(
        (group._sum.amount ?? new Prisma.Decimal(0))
          .minus(group._sum.refundedAmount ?? 0)
          .plus(group._sum.previewAdvance ?? 0)
      ),
    })),
    rows: orders.map((order) => ({
      id: order.id,
      date: order.createdAt,
      orderId: order.id,
      customerName: order.shippingName,
      childName: order.orderSession.childName,
      comicTitle: order.orderSession.comic.title,
      currency: order.currency,
      charged: money(order.amount),
      refunded: money(order.refundedAmount),
      previewCredit: money(order.previewAdvance),
      amount: money(
        order.amount.minus(order.refundedAmount).plus(order.previewAdvance)
      ),
      status: order.status,
    })),
    pagination: pagination(total, paging),
  };
}

const REFUND_SOURCE_TEXT = {
  RAZORPAY: {
    by: "Razorpay dashboard",
    why: "Refunded in the Razorpay dashboard",
  },
  DISPUTE_LOST: {
    by: "Customer's bank",
    why: "Dispute lost, the bank took the money back",
  },
} as const;

/** Staff names for a set of user ids. A person who no longer has an account is simply absent. */
async function staffNames(ids: (string | null | undefined)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (wanted.length === 0) return new Map<string, string>();
  const users = await prisma.user.findMany({
    where: { id: { in: wanted } },
    select: { id: true, name: true, email: true },
  });
  return new Map(users.map((user) => [user.id, user.name || user.email]));
}

/**
 * Orders of the window with money given back, cancelled ones included, newest first. The filter and
 * the total are the Refunded tile's: the refunded amount of each order, by the day the order was
 * placed. Each row carries its refunds (who, why, how far they got) from the refund ledger.
 */
export async function listBookRefunds(
  range: StatsRange,
  custom: CustomRange | undefined,
  paging: Page
) {
  const { since, until, echo } = windowOf(range, custom);
  const where: Prisma.OrderWhereInput = {
    refundedAmount: { gt: 0 },
    ...(since && { createdAt: { gte: since, ...(until && { lt: until }) } }),
  };

  const [groups, orders] = await Promise.all([
    prisma.order.groupBy({
      by: ["currency"],
      where,
      _sum: { refundedAmount: true },
      _count: true,
    }),
    prisma.order.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (paging.page - 1) * paging.pageSize,
      take: paging.pageSize,
      select: {
        id: true,
        createdAt: true,
        shippingName: true,
        amount: true,
        refundedAmount: true,
        currency: true,
        status: true,
        orderSession: {
          select: { childName: true, comic: { select: { title: true } } },
        },
        refunds: {
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            amount: true,
            status: true,
            source: true,
            reason: true,
            requestedById: true,
            failureReason: true,
            createdAt: true,
          },
        },
      },
    }),
  ]);
  const names = await staffNames(
    orders.flatMap((o) => o.refunds.map((r) => r.requestedById))
  );

  const total = groups.reduce((sum, group) => sum + group._count, 0);
  return {
    kind: "book-refunds" as const,
    ...echo,
    totals: groups.map((group) => ({
      key: "bookRefunds",
      currency: group.currency,
      count: group._count,
      amount: money(group._sum.refundedAmount),
    })),
    rows: orders.map((order) => ({
      id: order.id,
      date: order.createdAt,
      orderId: order.id,
      customerName: order.shippingName,
      childName: order.orderSession.childName,
      comicTitle: order.orderSession.comic.title,
      currency: order.currency,
      charged: money(order.amount),
      amount: money(order.refundedAmount),
      status: order.status,
      refunds: order.refunds.map((refund) => {
        const fixed =
          refund.source === "RAZORPAY" || refund.source === "DISPUTE_LOST"
            ? REFUND_SOURCE_TEXT[refund.source]
            : null;
        return {
          id: refund.id,
          date: refund.createdAt,
          amount: money(refund.amount),
          status: refund.status,
          source: refund.source,
          by:
            fixed?.by ??
            (refund.requestedById
              ? (names.get(refund.requestedById) ?? null)
              : null),
          reason: refund.reason ?? fixed?.why ?? null,
          failureReason: refund.failureReason,
        };
      }),
    })),
    pagination: pagination(total, paging),
  };
}

// ============================================================
// PAID PREVIEWS
// ============================================================

type PreviewBucket = PreviewRevenueBucket | PreviewRefundBucket;

/**
 * One row per record of the paid preview money, with the bucket and the day the overview gives it.
 * This is the classification of getPaidPreviewMoney, row by row instead of grouped: fees paid and
 * not used (held), used on a standing book (used), lapsed (taxable), and for the refund figures the
 * refund rows of fee payments plus refunded purchases that have none. If one changes, change both:
 * the test compares every list with the overview figures.
 */
function previewRecordsSql(
  buckets: readonly PreviewBucket[],
  since: Date | null,
  until: Date | null
) {
  const inRange = since
    ? until
      ? Prisma.sql`d >= ${since} AND d < ${until}`
      : Prisma.sql`d >= ${since}`
    : Prisma.sql`TRUE`;
  return Prisma.sql`
    FROM (
      SELECT
        p.id AS "paidPreviewId",
        NULL::text AS "refundId",
        CASE p.status::text
          WHEN 'PAID' THEN 'held'
          WHEN 'APPLIED' THEN
            CASE WHEN o.id IS NOT NULL
              AND o.status::text IN (${Prisma.join(REVENUE_STATUSES)})
              AND o."refundedAmount" < o.amount
            THEN 'used' ELSE 'held' END
          WHEN 'LAPSED' THEN
            -- A fee given back by a Refund Voucher before the lapse is not a kept, taxable fee.
            -- Two separate lookups, compared as the enum type, so each can use its unique index.
            CASE WHEN EXISTS (
              SELECT 1 FROM billing_documents rfv
              WHERE rfv."docType" = 'RFV'::"BillingDocType" AND rfv.status = 'ISSUED'::"BillingDocStatus"
                AND rfv."paidPreviewId" = p.id
            ) OR EXISTS (
              SELECT 1 FROM billing_documents rfv
              WHERE rfv."docType" = 'RFV'::"BillingDocType" AND rfv.status = 'ISSUED'::"BillingDocStatus"
                AND rfv."linkedDocumentId" = p."receiptDocumentId"
            ) THEN 'refundPending' ELSE 'taxable' END
          ELSE CASE WHEN p."disputeStatus" = 'lost' THEN 'lostDispute' ELSE 'refundPending' END
        END AS bucket,
        CASE p.status::text
          WHEN 'LAPSED' THEN p."lapsedAt"
          WHEN 'REFUNDED' THEN p."refundedAt"
          ELSE p."paidAt"
        END AS d,
        p.fee AS amount
      FROM paid_previews p
      LEFT JOIN orders o ON o.id = p."heldOrderId" AND p.status::text = 'APPLIED'
      WHERE p.status::text IN ('PAID', 'APPLIED', 'LAPSED', 'REFUNDED')
        AND NOT (
          p.status::text = 'REFUNDED'
          AND EXISTS (
            SELECT 1 FROM paid_preview_refunds r
            WHERE r."paidPreviewId" = p.id AND r."razorpayPaymentId" = p."razorpayPaymentId"
          )
        )
      UNION ALL
      SELECT
        p.id AS "paidPreviewId",
        r.id AS "refundId",
        CASE WHEN r.status::text IN ('PENDING', 'PROCESSED') THEN 'refunded' ELSE 'refundPending' END AS bucket,
        r."createdAt" AS d,
        (r.amount::numeric / 100) AS amount
      FROM paid_preview_refunds r
      JOIN paid_previews p ON p.id = r."paidPreviewId"
      WHERE r."razorpayPaymentId" = p."razorpayPaymentId"
        OR ('pay:' || r."razorpayPaymentId") = ANY(p."supersededRazorpayOrderIds")
    ) x
    WHERE d IS NOT NULL
      AND bucket IN (${Prisma.join(buckets as unknown as string[])})
      AND ${inRange}
  `;
}

type PreviewRecordRow = {
  paidPreviewId: string;
  refundId: string | null;
  bucket: PreviewBucket;
  d: Date;
  amount: Prisma.Decimal | string;
};

const PREVIEW_REFUND_ROUTES = [
  "/paid-preview/:paidPreviewId/refund",
  "/paid-preview/:paidPreviewId/retry-refund",
];

/** Who pressed a refund button for a purchase, from the record of admin actions. First one wins. */
async function previewRefundedBy(previewIds: string[]) {
  const who = new Map<string, string>();
  if (previewIds.length === 0) return who;
  const rows = await prisma.$queryRaw<
    { previewId: string; userId: string }[]
  >(Prisma.sql`
    SELECT DISTINCT ON (targets->>'paidPreviewId')
      targets->>'paidPreviewId' AS "previewId", "userId"
    FROM staff_action_log
    WHERE method = 'POST'
      AND route IN (${Prisma.join(PREVIEW_REFUND_ROUTES)})
      AND status BETWEEN 200 AND 299
      AND targets->>'paidPreviewId' IN (${Prisma.join(previewIds)})
    ORDER BY targets->>'paidPreviewId', "createdAt" ASC
  `);
  const names = await staffNames(rows.map((row) => row.userId));
  for (const row of rows) {
    const name = names.get(row.userId);
    if (name) who.set(row.previewId, name);
  }
  return who;
}

/**
 * Paid preview fees, or the refunds of them, for the window. `kind` picks the figures (revenue:
 * held, used, taxable; refunds: refunded, not completed, lost in a dispute), `bucket` narrows the
 * list to one of them. Totals are one entry per figure, straight from getPaidPreviewMoney, so they
 * are the overview's tiles for the same dates.
 */
export async function listPaidPreviewRecords(
  kind: "preview-revenue" | "preview-refunds",
  range: StatsRange,
  custom: CustomRange | undefined,
  bucket: PreviewBucket | undefined,
  paging: Page
) {
  const { since, until, echo } = windowOf(range, custom);
  const isRefunds = kind === "preview-refunds";
  const figures: readonly PreviewBucket[] = isRefunds
    ? PREVIEW_REFUND_BUCKETS
    : PREVIEW_REVENUE_BUCKETS;
  const listed = bucket ? [bucket] : figures;

  const tiles = await getPaidPreviewMoney(since, until);
  const totals = figures
    // Like the overview: the two refund extras only appear when there is something in them.
    .filter(
      (key) => !isRefunds || key === "refunded" || tiles.range[key].count > 0
    )
    .map((key) => {
      const part = tiles.range[key];
      return {
        key,
        currency: "INR",
        count: part.count,
        amount: money(part.amount),
        ...(key === "taxable" && {
          taxableValue: money(tiles.range.taxable.taxableValue),
          gst: money(tiles.range.taxable.gst),
        }),
      };
    });
  const total = listed.reduce((sum, key) => sum + tiles.range[key].count, 0);

  const found = await prisma.$queryRaw<PreviewRecordRow[]>(Prisma.sql`
    SELECT "paidPreviewId", "refundId", bucket, d, amount
    ${previewRecordsSql(listed, since, until)}
    ORDER BY d DESC, COALESCE("refundId", "paidPreviewId") DESC
    LIMIT ${paging.pageSize} OFFSET ${(paging.page - 1) * paging.pageSize}
  `);

  const previewIds = [...new Set(found.map((row) => row.paidPreviewId))];
  const refundIds = found.flatMap((row) =>
    row.refundId ? [row.refundId] : []
  );
  const [previews, refunds, cancelled, by] = await Promise.all([
    prisma.paidPreview.findMany({
      where: { id: { in: previewIds } },
      include: {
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
    prisma.paidPreviewRefund.findMany({ where: { id: { in: refundIds } } }),
    prisma.order.findMany({
      where: { paidPreviewId: { in: previewIds }, status: "CANCELLED" },
      select: { paidPreviewId: true },
    }),
    isRefunds
      ? previewRefundedBy(previewIds)
      : Promise.resolve(new Map<string, string>()),
  ]);
  const users = await prisma.user.findMany({
    where: { id: { in: previews.map((p) => p.userId) } },
    select: { id: true, name: true, email: true },
  });
  // A lapsed fee in the new numbering has its Tax Invoice among the billing documents, and that is what it shows.
  const invoices = await prisma.billingDocument.findMany({
    where: { docType: "INV", status: "ISSUED", paidPreviewId: { in: previewIds } },
    select: {
      paidPreviewId: true,
      serial: true,
      taxableValue: true,
      cgst: true,
      sgst: true,
      igst: true,
    },
  });
  const invoiceByPreview = new Map(invoices.map((i) => [i.paidPreviewId, i]));
  const userById = new Map(users.map((u) => [u.id, u]));
  const previewById = new Map(previews.map((p) => [p.id, p]));
  const refundById = new Map(refunds.map((r) => [r.id, r]));
  const cancelledPreviews = new Set(cancelled.map((o) => o.paidPreviewId));

  const rows = found.flatMap((row) => {
    const preview = previewById.get(row.paidPreviewId);
    if (!preview) return [];
    const user = userById.get(preview.userId);
    const refund = row.refundId ? refundById.get(row.refundId) : undefined;
    const invoice = invoiceByPreview.get(preview.id);
    const lapsedTax =
      row.bucket !== "taxable"
        ? null
        : invoice
          ? {
              taxable: invoice.taxableValue,
              gst: invoice.cgst.plus(invoice.sgst).plus(invoice.igst),
            }
          : taxOfLapsedFee(preview);
    return [
      {
        id: row.refundId ?? preview.id,
        date: row.d,
        previewId: preview.id,
        orderId:
          (preview.status === "APPLIED" ? preview.heldOrderId : null) ??
          preview.orderSession.order?.id ??
          null,
        customerName: user?.name ?? null,
        customerEmail: user?.email ?? preview.orderSession.notificationEmail,
        childName: preview.orderSession.childName,
        comicTitle: preview.orderSession.comic.title,
        currency: "INR",
        bucket: row.bucket,
        amount: money(row.amount),
        status: preview.status,
        expiresAt: preview.expiresAt,
        invoiceNumber: invoice?.serial ?? preview.invoiceNumber,
        ...(lapsedTax && {
          taxableValue: money(lapsedTax.taxable),
          gst: money(lapsedTax.gst),
        }),
        ...(isRefunds && {
          refund: {
            status: refund?.status ?? null,
            // The refund is of a payment that bought nothing, not of the fee.
            extraPayment:
              !!refund &&
              refund.razorpayPaymentId !== preview.razorpayPaymentId,
            by: by.get(preview.id) ?? null,
            reason: previewRefundReason({
              disputeLost: row.bucket === "lostDispute",
              extraPayment:
                !!refund &&
                refund.razorpayPaymentId !== preview.razorpayPaymentId,
              orderCancelled: cancelledPreviews.has(preview.id),
              refundedByStaff: by.has(preview.id),
            }),
            failureReason: refund?.failureReason ?? null,
          },
        }),
      },
    ];
  });

  return {
    kind,
    ...echo,
    bucket: bucket ?? null,
    totals,
    rows,
    pagination: pagination(total, paging),
  };
}

/**
 * Why a fee was given back, as far as it can be told. Paid preview refunds keep no reason of their
 * own: this is read from what else is on record, and is null when nothing says.
 */
function previewRefundReason(input: {
  disputeLost: boolean;
  extraPayment: boolean;
  orderCancelled: boolean;
  refundedByStaff: boolean;
}): string | null {
  if (input.disputeLost) return "Dispute lost, the bank took the money back";
  if (input.extraPayment) return "An extra payment, sent back";
  if (input.orderCancelled) return "The book order was cancelled";
  if (input.refundedByStaff) return "Unused fee refunded by staff";
  return null;
}
