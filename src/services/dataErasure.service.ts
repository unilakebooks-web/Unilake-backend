import { createHash } from "node:crypto";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { Prisma } from "../generated/prisma/client.js";
import type { DataRequest } from "../generated/prisma/client.js";
import {
  countPrefix,
  deleteKeyChecked,
  deletePrefix,
  objectExists,
  pdfKeyFor,
} from "../lib/r2.js";
import {
  isInSessionFolder,
  recordedSessionKeys,
} from "../utils/deletionKeys.js";
import { scrubPaymentPayload } from "../utils/scrubPaymentPayload.js";
import {
  PAYMENT_IN_FLIGHT_MS,
  RAZORPAY_CALL_TIMEOUT_MS,
} from "../config/dataDeletion.js";
import {
  ERASED_NAME,
  ERASURE_MAX_ATTEMPTS,
  ERASURE_RAZORPAY_CALLS,
  ERASURE_RECHECK_AFTER_MS,
  ERASURE_RECHECK_BATCH,
  NOT_COVERED_UNVERIFIED,
  REFUND_CACHE_MS,
  ERASURE_STALE_RUN_MS,
  ERASURE_SWEEP_BATCH,
  erasedEmail,
} from "../config/dataRequests.js";
import {
  checkRazorpay,
  eventHitRazorpayIds,
  linkedPaymentEventCount,
  realRazorpayReader,
  type RazorpayReader,
} from "./dataDeletionGuard.service.js";
import { deliveredAfterFailure } from "../utils/courierOutcome.js";
import { createTtlCache } from "../utils/ttlCache.js";
import {
  findContactEnquiryIds,
  findSubjectSessionIds,
  subjectAddresses,
  type DataSubject,
} from "./dataSubject.service.js";
import { notifyDataErased } from "./notification.service.js";
import { ConflictError, NotFoundError } from "../utils/errors.js";

// Erasure of one person's data. Order rows stay (amounts, dates, bill number, state, city, pin code)
// and lose name, street, phone and email; the account row stays, emptied, because coupon uses point
// at it. Files go first, rows last, and every step can be repeated, so a run that stopped half way is
// simply run again. No storage or Razorpay call is made inside a transaction.

export interface ErasureDeps {
  now: () => Date;
  rzp: RazorpayReader;
}

export const defaultErasureDeps: ErasureDeps = {
  now: () => new Date(),
  rzp: realRazorpayReader,
};

export interface Blocker {
  code:
    | "STAFF_ACCOUNT"
    | "ORDER_NOT_DELIVERED"
    | "PAYMENT_OPEN"
    | "REFUND_UNFINISHED"
    | "BOOK_BEING_MADE";
  message: string;
  orderId?: string;
}

/** Order statuses after which the delivery address is no longer needed, or that never needed it yet. */
const CLOSED_STATUSES = ["DELIVERED", "CANCELLED", "CREATED"];

const TX_OPTIONS = { maxWait: 20_000, timeout: 30_000 };

export const subjectOfRequest = (
  request: Pick<DataRequest, "userId" | "emailAtRequest" | "emailConfirmed">
): DataSubject => ({
  userId: request.userId,
  email: request.emailAtRequest,
  emailConfirmed: request.emailConfirmed,
});

export const hashEmail = (email: string): string =>
  `sha256:${createHash("sha256").update(email).digest("hex")}`;

const orderSelect = {
  id: true,
  orderSessionId: true,
  status: true,
  updatedAt: true,
  razorpayOrderId: true,
  supersededRazorpayOrderIds: true,
  trackingStatus: true,
} satisfies Prisma.OrderSelect;

type ErasureOrder = Prisma.OrderGetPayload<{ select: typeof orderSelect }>;

const razorpayIdsOf = (order: {
  razorpayOrderId: string | null;
  supersededRazorpayOrderIds: string[];
}): string[] =>
  [order.razorpayOrderId, ...order.supersededRazorpayOrderIds].filter(
    (v): v is string => !!v
  );

/**
 * For an order the gateway does not know: true when each of its payment orders is either unknown too
 * or shows nothing paid. Only for an order with no stored payment event.
 */
async function neverPaid(
  order: ErasureOrder,
  now: Date,
  budget: { left: number },
  reader: RazorpayReader
): Promise<boolean> {
  for (const id of razorpayIdsOf(order)) {
    const one = { razorpayOrderId: id, supersededRazorpayOrderIds: [] };
    const verdict = await checkRazorpay(one, now, false, budget, reader);
    if (verdict.kind === "clear") continue;
    if (verdict.kind !== "blocked" || verdict.reason !== "unknown_order")
      return false;
  }
  return true;
}

/** Changes when the order does, so an answer about its money is not reused after that. */
const orderStateKey = (order: ErasureOrder): string =>
  `${order.id}:${order.status}:${order.razorpayOrderId}`;

export const refundCache = createTtlCache(REFUND_CACHE_MS, 500);

/** True only when Razorpay shows money was taken and all of it was given back. Any doubt is false. */
async function refundedInFull(
  order: ErasureOrder,
  budget: { left: number },
  reader: RazorpayReader
): Promise<boolean> {
  let refunded = false;
  for (const id of razorpayIdsOf(order)) {
    if (budget.left <= 0) return false;
    budget.left -= 1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const answer = (await Promise.race([
        reader.fetchPayments(id),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("razorpay_timeout")),
            RAZORPAY_CALL_TIMEOUT_MS
          );
        }),
      ])) as { items?: { status?: unknown }[]; count?: unknown };
      if (!Array.isArray(answer?.items) || answer.count !== answer.items.length)
        return false;
      for (const payment of answer.items) {
        if (payment.status === "refunded") refunded = true;
        else if (payment.status !== "failed") return false;
      }
    } catch (error) {
      logger.warn(
        { razorpayOrderId: id, errorName: (error as Error)?.name },
        "[Data requests] payments read failed"
      );
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
  return refunded;
}

const loadOrders = (
  sessionIds: string[],
  db: Prisma.TransactionClient | typeof prisma = prisma
): Promise<ErasureOrder[]> =>
  db.order.findMany({
    where: { orderSessionId: { in: sessionIds } },
    select: orderSelect,
  });

/** What the database alone says stands in the way. Asked again under the row locks. */
async function databaseBlockers(
  subject: DataSubject,
  sessionIds: string[],
  orders: ErasureOrder[],
  now: Date,
  db: Prisma.TransactionClient | typeof prisma,
  settled: ReadonlySet<string>
): Promise<Blocker[]> {
  const blockers: Blocker[] = [];
  if (subject.userId) {
    const user = await db.user.findUnique({
      where: { id: subject.userId },
      select: { role: true },
    });
    if (user && user.role !== "USER") {
      blockers.push({
        code: "STAFF_ACCOUNT",
        message: "This is a team account. Remove its admin role first.",
      });
    }
  }
  for (const order of orders) {
    // A late delivery after a courier failure is a delivery. A returned, lost or cancelled parcel is
    // not: it stays open until its money is given back.
    if (settled.has(orderStateKey(order)) || deliveredAfterFailure(order))
      continue;
    if (!CLOSED_STATUSES.includes(order.status)) {
      blockers.push({
        code: "ORDER_NOT_DELIVERED",
        message:
          "An order has not been delivered or refunded yet. Its address is still needed.",
        orderId: order.id,
      });
      continue;
    }
    if (order.status !== "CREATED") continue;
    const ids = razorpayIdsOf(order);
    const paid =
      (await linkedPaymentEventCount(order.id, db)) > 0 ||
      (await eventHitRazorpayIds(ids, undefined, db)).size > 0;
    const justStarted =
      !!order.razorpayOrderId &&
      now.getTime() - order.updatedAt.getTime() < PAYMENT_IN_FLIGHT_MS;
    if (paid || justStarted) {
      blockers.push({
        code: "PAYMENT_OPEN",
        message: paid
          ? "A payment was received for an order that is not yet marked paid."
          : "A payment for an order was started a short while ago.",
        orderId: order.id,
      });
    }
  }
  // Money still on its way back: the order and its email stay until it arrived.
  const refunds = await db.orderRefund.findMany({
    where: {
      // An order Razorpay shows as paid back in full is settled, here as in the preview.
      orderId: {
        in: orders.filter((o) => !settled.has(orderStateKey(o))).map((o) => o.id),
      },
      // Closed: a later refund succeeded, or an admin noted that nothing more is needed.
      OR: [
        { status: { in: ["REQUESTED", "PENDING"] } },
        { status: "FAILED", closedAt: null },
      ],
    },
    select: {
      orderId: true,
      status: true,
      order: { select: { amount: true, refundedAmount: true } },
    },
  });
  const unfinished = new Set(
    refunds
      // A failed attempt no longer matters once the order is paid back in full.
      .filter((r) => r.status !== "FAILED" || r.order.refundedAmount.lt(r.order.amount))
      .map((r) => r.orderId)
  );
  for (const orderId of unfinished) {
    blockers.push({
      code: "REFUND_UNFINISHED",
      message: "A refund of an order has not finished yet.",
      orderId,
    });
  }
  // A page still being made could be written after the files are deleted.
  const live = await db.pageVersion.count({
    where: {
      orderSessionId: { in: sessionIds },
      status: { notIn: ["SD_READY", "FAILED"] },
    },
  });
  if (live > 0) {
    blockers.push({
      code: "BOOK_BEING_MADE",
      message: "A book is being made at the moment.",
    });
  }
  return blockers;
}

interface Standing {
  blockers: Blocker[];
  /** Orders whose money was all given back, checked again under the row locks. */
  settled: Set<string>;
}

/**
 * Everything that stands in the way, Razorpay included. Call outside any transaction. With
 * `live: false` (a page view) abandoned checkouts are not looked up and a refund answer is reused.
 */
async function checkStanding(
  subject: DataSubject,
  deps: ErasureDeps,
  live: boolean
): Promise<Standing> {
  const now = deps.now();
  const sessionIds = await findSubjectSessionIds(subject);
  const orders = await loadOrders(sessionIds);
  const budget = { left: ERASURE_RAZORPAY_CALLS };
  const refunded = (order: ErasureOrder) =>
    live
      ? refundedInFull(order, budget, deps.rzp)
      : refundCache.get(orderStateKey(order), () =>
          refundedInFull(order, budget, deps.rzp)
        );

  const settled = new Set<string>();
  const first = await databaseBlockers(
    subject,
    sessionIds,
    orders,
    now,
    prisma,
    settled
  );
  const blocked = new Set(first.map((b) => b.orderId));
  for (const order of orders) {
    if (!blocked.has(order.id)) continue;
    if (await refunded(order)) settled.add(orderStateKey(order));
  }
  const blockers = first.filter(
    (b) =>
      !orders.some((o) => o.id === b.orderId && settled.has(orderStateKey(o)))
  );
  if (!live) return { blockers, settled };

  for (const order of orders) {
    if (order.status !== "CREATED" || blocked.has(order.id)) continue;
    if (!order.razorpayOrderId) continue;
    const verdict = await checkRazorpay(order, now, false, budget, deps.rzp);
    if (verdict.kind === "clear") continue;
    // Unknown to the gateway and no payment message stored: nothing was paid, so it is closed.
    if (
      verdict.kind === "blocked" &&
      verdict.reason === "unknown_order" &&
      (await neverPaid(order, now, budget, deps.rzp))
    )
      continue;
    // A refund hides behind an earlier declined attempt, so any block is looked at again.
    if (verdict.kind === "blocked" && (await refunded(order))) {
      settled.add(orderStateKey(order));
      continue;
    }
    blockers.push({
      code: "PAYMENT_OPEN",
      message:
        verdict.kind !== "blocked"
          ? "The payment status of an order could not be checked. Please try again later."
          : "A payment for an order is open or was recently tried.",
      orderId: order.id,
    });
  }
  return { blockers, settled };
}

export async function findErasureBlockers(
  subject: DataSubject,
  deps: ErasureDeps = defaultErasureDeps,
  { live = true }: { live?: boolean } = {}
): Promise<Blocker[]> {
  return (await checkStanding(subject, deps, live)).blockers;
}

/** The dry run: what an erasure would change, as counts, with whatever blocks it. Changes nothing. */
export async function previewErasure(
  subject: DataSubject,
  deps: ErasureDeps = defaultErasureDeps
) {
  const sessionIds = await findSubjectSessionIds(subject);
  const orders = await loadOrders(sessionIds);
  const orderIds = orders.map((o) => o.id);
  const addresses = await subjectAddresses(subject);
  const userId = subject.userId;

  let photoFiles = 0;
  let pageFiles = 0;
  let pdfFiles = 0;
  for (const id of sessionIds) {
    photoFiles += await countPrefix("private", `sessions/${id}/`);
    pageFiles += await countPrefix("public", `sessions/${id}/`);
    // Print PDFs are private; one not yet moved is still in the public bucket.
    if (
      (await objectExists("public", pdfKeyFor(id))) ||
      (await objectExists("private", pdfKeyFor(id)))
    )
      pdfFiles += 1;
  }

  return {
    blockers: await findErasureBlockers(subject, deps),
    changes: {
      account: userId ? 1 : 0,
      books: sessionIds.length,
      ordersAnonymised: orders.length,
      addressHistory: await prisma.orderAddressChange.count({
        where: { orderId: { in: orderIds } },
      }),
      savedAddresses: userId
        ? await prisma.savedAddress.count({ where: { userId } })
        : 0,
      sharedLinks: await prisma.sessionShare.count({
        where: { orderSessionId: { in: sessionIds } },
      }),
      contactMessages: (await findContactEnquiryIds(subject)).length,
      bookReviews: await prisma.bookReview.count({
        where: { orderSessionId: { in: sessionIds } },
      }),
      emailRecords:
        (await prisma.reminderSend.count({
          where: {
            OR: [
              { orderSessionId: { in: sessionIds } },
              { email: { in: addresses } },
            ],
          },
        })) +
        (await prisma.broadcastRecipient.count({
          where: { email: { in: addresses } },
        })) +
        (await prisma.newsletterSubscriber.count({
          where: { email: { in: addresses } },
        })),
    },
    files: { photos: photoFiles, pages: pageFiles, pdfs: pdfFiles },
    notCovered: subject.emailConfirmed ? [] : [...NOT_COVERED_UNVERIFIED],
    kept: [
      "Order amounts, dates, bill number, coupon, payment ids, state, city, pin code and country",
      "Coupon uses",
      "The list of addresses that asked us to stop emails",
    ],
  };
}

class Blocked extends Error {
  constructor(public readonly blockers: Blocker[]) {
    super("blocked");
  }
}

/**
 * Locks the orders and sessions, checks them again, and marks the files as deleted before any is
 * touched. The marks are the ones automatic deletion sets: a payment that lands later is flagged to
 * the team, no new checkout can start, and automatic deletion leaves these books alone.
 */
async function claimBooks(
  request: DataRequest,
  subject: DataSubject,
  sessionIds: string[],
  now: Date,
  settled: ReadonlySet<string>
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    // Orders first, then sessions: the order the payment webhook locks them in.
    await tx.$queryRaw`SELECT "id" FROM "orders" WHERE "orderSessionId" = ANY(${sessionIds}::text[]) FOR UPDATE`;
    await tx.$queryRaw`SELECT "id" FROM "order_sessions" WHERE "id" = ANY(${sessionIds}::text[]) FOR UPDATE`;
    const orders = await loadOrders(sessionIds, tx);
    const blockers = await databaseBlockers(
      subject,
      sessionIds,
      orders,
      now,
      tx,
      settled
    );
    if (blockers.length > 0) throw new Blocked(blockers);

    await tx.$executeRaw`UPDATE "order_sessions" SET "photoDeletedAt" = COALESCE("photoDeletedAt", ${now}), "filesDeletedAt" = COALESCE("filesDeletedAt", ${now}), "expiresAt" = LEAST("expiresAt", ${now}) WHERE "id" = ANY(${sessionIds}::text[])`;
    await tx.$executeRaw`UPDATE "orders" SET "pdfDeletedAt" = ${now} WHERE "orderSessionId" = ANY(${sessionIds}::text[]) AND "pdfUrl" IS NOT NULL AND "pdfDeletedAt" IS NULL`;
    await tx.sessionShare.deleteMany({
      where: { orderSessionId: { in: sessionIds } },
    });
    // An unfinished automatic deletion of these books would find them empty and report missing files.
    await tx.deletionItem.updateMany({
      where: {
        subjectId: { in: [...sessionIds, ...orders.map((o) => o.id)] },
        state: { in: ["CLAIMED", "FAILED"] },
      },
      data: { state: "DONE", doneAt: now, lastError: "erased_on_request" },
    });
    await tx.dataRequest.update({
      where: { id: request.id },
      data: { filesStartedAt: request.filesStartedAt ?? now },
    });
  }, TX_OPTIONS);
}

/** A failure that running again cannot mend. */
class NeedsPerson extends Error {}

/** Deletes each book's photos, pages and PDF, and checks that nothing is left. */
async function deleteBookFiles(sessionIds: string[]): Promise<number> {
  let deleted = 0;
  for (const id of sessionIds) {
    const session = await prisma.orderSession.findUnique({
      where: { id },
      select: {
        rawPhotoUrls: true,
        bestPhotoUrl: true,
        pageVersions: {
          select: {
            textStampedUrl: true,
            previewImageUrl: true,
            displayImageUrl: true,
            finalImageUrl: true,
          },
        },
      },
    });
    if (!session) continue;
    // A recorded file outside the book's own folder would be missed: stop and let a person look.
    const recorded = recordedSessionKeys(session);
    for (const [bucket, keys] of [
      ["private", recorded.privateKeys],
      ["public", recorded.publicKeys],
    ] as const) {
      for (const key of keys) {
        if (!isInSessionFolder(id, key) && (await objectExists(bucket, key))) {
          throw new NeedsPerson("a recorded file is outside the book's folder");
        }
      }
    }
    const folder = `sessions/${id}/`;
    deleted += await deletePrefix("private", folder);
    deleted += await deletePrefix("public", folder);
    const pdf = pdfKeyFor(id);
    for (const bucket of ["public", "private"] as const) {
      if (await objectExists(bucket, pdf)) {
        await deleteKeyChecked(bucket, pdf);
        deleted += 1;
      }
    }
    const left =
      (await countPrefix("private", folder)) +
      (await countPrefix("public", folder));
    if (
      left > 0 ||
      (await objectExists("public", pdf)) ||
      (await objectExists("private", pdf))
    ) {
      throw new Error("files are left after deleting");
    }
  }
  return deleted;
}

/** Stored payment and courier messages about these orders, linked to them or not. */
async function scrubMessages(
  tx: Prisma.TransactionClient,
  orders: {
    id: string;
    razorpayOrderId: string | null;
    supersededRazorpayOrderIds: string[];
    awbNumber: string | null;
    replacedAwbNumbers?: string[];
  }[],
  /** Payment orders of preview fees: they belong to no book order. */
  previewRazorpayIds: string[] = []
): Promise<number> {
  const orderIds = orders.map((o) => o.id);
  if (orderIds.length === 0 && previewRazorpayIds.length === 0) return 0;
  const razorpayIds = [...orders.flatMap(razorpayIdsOf), ...previewRazorpayIds];
  const awbs = orders.flatMap((o) => [
    ...(o.awbNumber ? [o.awbNumber] : []),
    ...(o.replacedAwbNumbers ?? []),
  ]);
  const rows = await tx.$queryRaw<{ id: string; payloadJson: unknown }[]>`
    SELECT "id", "payloadJson" FROM "webhook_events"
    WHERE "orderId" = ANY(${orderIds}::text[])
      OR COALESCE(
        "payloadJson"->'payload'->'payment'->'entity'->>'order_id',
        "payloadJson"->'payload'->'order'->'entity'->>'id'
      ) = ANY(${razorpayIds}::text[])
      OR ("source" = 'shiprocket' AND "payloadJson"->>'awb' = ANY(${awbs}::text[]))
  `;
  for (const row of rows) {
    await tx.webhookEvent.update({
      where: { id: row.id },
      data: {
        payloadJson: scrubPaymentPayload(
          row.payloadJson
        ) as Prisma.InputJsonValue,
      },
    });
  }
  return rows.length;
}

/** The person's other requests keep no readable address, and none of them stays open. */
async function scrubOtherRequests(
  tx: Prisma.TransactionClient,
  requestId: string,
  userId: string | null,
  addresses: string[],
  now: Date
): Promise<void> {
  const rows = await tx.dataRequest.findMany({
    where: {
      id: { not: requestId },
      OR: [
        ...(userId ? [{ userId }] : []),
        ...(addresses.length > 0
          ? [{ emailAtRequest: { in: addresses } }]
          : []),
      ],
    },
    select: { id: true, status: true, emailAtRequest: true },
  });
  for (const row of rows) {
    const open = ["SCHEDULED", "WAITING", "FAILED"].includes(row.status);
    await tx.dataRequest.update({
      where: { id: row.id },
      data: {
        emailAtRequest: row.emailAtRequest.startsWith("sha256:")
          ? row.emailAtRequest
          : hashEmail(row.emailAtRequest),
        waitReason: null,
        ...(open ? { status: "CANCELLED" as const, doneAt: now } : {}),
      },
    });
  }
}

/** Every database change, and the request marked done, in one transaction. */
async function eraseRecords(
  request: DataRequest,
  subject: DataSubject,
  claimedSessionIds: string[],
  filesDeleted: number,
  now: Date,
  settled: ReadonlySet<string>
): Promise<void> {
  const userId = subject.userId;
  await prisma.$transaction(async (tx) => {
    const sessionIds = await findSubjectSessionIds(subject, tx);
    // A book started while the files were being deleted still has its files: run again.
    if (sessionIds.some((id) => !claimedSessionIds.includes(id))) {
      throw new Error("a new book appeared during the run");
    }
    // Orders first, then sessions, as above. A payment may have landed while the files were deleted.
    await tx.$queryRaw`SELECT "id" FROM "orders" WHERE "orderSessionId" = ANY(${sessionIds}::text[]) FOR UPDATE`;
    await tx.$queryRaw`SELECT "id" FROM "order_sessions" WHERE "id" = ANY(${sessionIds}::text[]) FOR UPDATE`;
    const orders = await tx.order.findMany({
      where: { orderSessionId: { in: sessionIds } },
      select: { ...orderSelect, awbNumber: true, replacedAwbNumbers: true },
    });
    const blockers = await databaseBlockers(
      subject,
      sessionIds,
      orders,
      now,
      tx,
      settled
    );
    if (blockers.length > 0) throw new Blocked(blockers);
    const orderIds = orders.map((o) => o.id);
    const ordered = orders.map((o) => o.orderSessionId);
    const addresses = await subjectAddresses(subject, tx);
    const placeholder = erasedEmail(userId ?? request.id);
    const person = {
      notificationEmail: null,
      shippingName: null,
      shippingLine1: null,
      shippingLine2: null,
      shippingPhone: null,
    };
    const book = {
      ...person,
      childName: null,
      pronounKey: null,
      age: null,
      birthMonth: null,
      rawPhotoUrls: [],
      bestPhotoUrl: null,
      photoScoreJson: Prisma.DbNull,
    };

    // A book with an order keeps city, state, pin code and country, as its order does.
    await tx.orderSession.updateMany({
      where: { id: { in: ordered } },
      data: book,
    });
    await tx.orderSession.updateMany({
      where: { id: { in: sessionIds.filter((id) => !ordered.includes(id)) } },
      data: {
        ...book,
        shippingCity: null,
        shippingState: null,
        shippingZip: null,
        shippingCountry: null,
      },
    });
    const previews = await tx.paidPreview.findMany({
      where: { orderSessionId: { in: sessionIds } },
      select: { razorpayOrderId: true, supersededRazorpayOrderIds: true },
    });
    const messages = await scrubMessages(tx, orders, previews.flatMap(razorpayIdsOf));
    await tx.order.updateMany({
      where: { id: { in: orderIds } },
      data: { ...person, pdfDownloadUrl: null, pdfDownloadExpiry: null },
    });
    // Free text an admin or Razorpay wrote about a cancellation or refund may name the person.
    await tx.order.updateMany({
      where: { id: { in: orderIds }, cancelReason: { not: null } },
      data: { cancelReason: null },
    });
    await tx.orderRefund.updateMany({
      where: { orderId: { in: orderIds } },
      data: { reason: null, failureReason: null },
    });
    // The admin's closing note is kept with the failure reason, so it goes too.
    await tx.extraPaymentRefund.updateMany({
      where: { orderId: { in: orderIds } },
      data: { failureReason: null },
    });
    await tx.orderAddressChange.updateMany({
      where: { orderId: { in: orderIds } },
      data: { before: {}, after: {}, syncNote: null },
    });

    // Preview purchases are kept like orders, without the person. An unused credit ends now.
    await tx.paidPreview.updateMany({
      where: { orderSessionId: { in: sessionIds } },
      data: { notificationEmail: null, buyerName: null },
    });
    await tx.paidPreview.updateMany({
      where: { orderSessionId: { in: sessionIds }, status: "PAID" },
      data: { expiresAt: now },
    });
    await tx.paidPreviewRefund.updateMany({
      where: { paidPreview: { orderSessionId: { in: sessionIds } } },
      data: { failureReason: null },
    });

    const savedAddresses = userId
      ? (await tx.savedAddress.deleteMany({ where: { userId } })).count
      : 0;
    // The reminder rows stay, so that no reminder goes out a second time; only the address goes.
    await tx.reminderSend.updateMany({
      where: {
        OR: [
          { orderSessionId: { in: sessionIds } },
          { email: { in: addresses } },
        ],
      },
      data: { email: placeholder },
    });
    // The tracked links and clicks of these mails go with their recipient rows (they are deleted with them).
    await tx.broadcastRecipient.deleteMany({
      where: { email: { in: addresses } },
    });
    // A newsletter signup, with its pending confirmation link and consent record. The opt-out below keeps the address from being mailed.
    await tx.newsletterSubscriber.deleteMany({
      where: { email: { in: addresses } },
    });
    await tx.emailUnsubscribeToken.deleteMany({
      where: {
        OR: [
          { email: { in: addresses } },
          { orderSessionId: { in: sessionIds } },
        ],
      },
    });
    // A review is the customer's own words under their first name, like a contact message: it is deleted, not
    // kept without the name. Its link goes too, so an old email cannot write a new one.
    const bookReviews = (
      await tx.bookReview.deleteMany({
        where: { orderSessionId: { in: sessionIds } },
      })
    ).count;
    await tx.bookReviewLink.deleteMany({
      where: { orderSessionId: { in: sessionIds } },
    });
    for (const where of [
      ...(userId ? [{ userId }] : []),
      ...addresses.map((email) => ({ email })),
    ]) {
      await tx.marketingConsent.updateMany({
        where: { ...where, withdrawnAt: null },
        data: { withdrawnAt: now },
      });
    }
    if (userId) {
      await tx.marketingConsent.updateMany({
        where: { userId },
        data: { email: hashEmail(subject.email) },
      });
    }
    await scrubOtherRequests(tx, request.id, userId, addresses, now);
    // Keeps the emptied account out of every reminder and offer that would pick it by its orders.
    await tx.emailOptOut.upsert({
      where: { email: placeholder },
      create: { email: placeholder },
      update: {},
    });
    const contactMessages = (
      await tx.contactEnquiry.deleteMany({
        where: { id: { in: await findContactEnquiryIds(subject, tx) } },
      })
    ).count;
    await tx.verification.deleteMany({
      where: {
        OR: [
          { identifier: { in: addresses } },
          ...(userId ? [{ value: userId }, { identifier: userId }] : []),
        ],
      },
    });
    if (userId) {
      await tx.session.deleteMany({ where: { userId } });
      await tx.account.deleteMany({ where: { userId } });
      const emptied = await tx.user.updateMany({
        where: { id: userId, role: "USER" },
        data: {
          name: ERASED_NAME,
          email: placeholder,
          emailVerified: false,
          image: null,
        },
      });
      // Made a team account during the run: undo everything, the next run says why it waits.
      if (emptied.count !== 1)
        throw new Error("the account could not be emptied");
    }
    await tx.dataRequest.update({
      where: { id: request.id },
      data: {
        status: "DONE",
        doneAt: now,
        emailAtRequest: hashEmail(subject.email),
        waitReason: null,
        resultJson: {
          books: sessionIds.length,
          orders: orderIds.length,
          files: filesDeleted,
          savedAddresses,
          contactMessages,
          bookReviews,
          paymentMessages: messages,
          // Kept until the folders are emptied once more, for an upload that arrived afterwards.
          recheck: true,
          sessionIds,
        },
      },
    });
  }, TX_OPTIONS);
}

export interface ErasureOutcome {
  status: DataRequest["status"];
  blockers?: Blocker[];
}

/**
 * Runs one erasure request. Safe to call again at any point: a finished request does nothing, and a
 * request another run holds is left to it.
 */
export async function runErasure(
  requestId: string,
  deps: ErasureDeps = defaultErasureDeps,
  handledBy?: string
): Promise<ErasureOutcome> {
  const now = deps.now();
  const request = await prisma.dataRequest.findUnique({
    where: { id: requestId },
  });
  if (!request || request.type !== "ERASE") {
    throw new NotFoundError("Erasure request not found");
  }
  if (request.status === "DONE") return { status: "DONE" };
  if (request.status === "CANCELLED" || request.status === "REFUSED") {
    throw new ConflictError("This request is closed");
  }
  if (request.runAfter && now < request.runAfter) {
    throw new ConflictError(
      "The waiting period of this request has not ended yet"
    );
  }
  const stale = new Date(now.getTime() - ERASURE_STALE_RUN_MS);
  const { count } = await prisma.dataRequest.updateMany({
    where: {
      id: requestId,
      OR: [
        { status: { in: ["SCHEDULED", "WAITING", "FAILED"] } },
        { status: "RUNNING", runStartedAt: { lt: stale } },
      ],
    },
    data: {
      status: "RUNNING",
      runStartedAt: now,
      // A run that died half way counts as a failed one.
      ...(request.status === "RUNNING" ? { attempts: { increment: 1 } } : {}),
      ...(handledBy ? { handledBy } : {}),
    },
  });
  if (count === 0) return { status: "RUNNING" };

  const subject = subjectOfRequest(request);
  let step = "check";
  try {
    const { blockers, settled } = await checkStanding(subject, deps, true);
    if (blockers.length > 0) throw new Blocked(blockers);
    const sessionIds = await findSubjectSessionIds(subject);
    step = "lock";
    await claimBooks(request, subject, sessionIds, deps.now(), settled);
    step = "files";
    const files = await deleteBookFiles(sessionIds);
    step = "records";
    await eraseRecords(
      request,
      subject,
      sessionIds,
      files,
      deps.now(),
      settled
    );
  } catch (error) {
    if (error instanceof Blocked) {
      await prisma.dataRequest.updateMany({
        where: { id: requestId, status: "RUNNING" },
        data: {
          status: "WAITING",
          waitReason: [...new Set(error.blockers.map((b) => b.message))].join(
            " "
          ),
        },
      });
      return { status: "WAITING", blockers: error.blockers };
    }
    logger.error(
      { err: error, requestId, step },
      "[Data requests] erasure failed"
    );
    const person = error instanceof NeedsPerson;
    const attempts = person
      ? ERASURE_MAX_ATTEMPTS
      : (request.attempts ?? 0) + (request.status === "RUNNING" ? 2 : 1);
    await prisma.dataRequest.updateMany({
      where: { id: requestId, status: "RUNNING" },
      data: {
        status: "FAILED",
        attempts,
        waitReason: person
          ? `Failed at step: ${step}: ${error.message}. A person must look before it is run again.`
          : attempts >= ERASURE_MAX_ATTEMPTS
            ? `Failed at step: ${step}. Tried ${attempts} times. Run it by hand.`
            : `Failed at step: ${step}. It will be tried again.`,
      },
    });
    return { status: "FAILED" };
  }
  logger.info({ requestId }, "[Data requests] erasure done");
  // The last mail, to the address held in memory: the stored one is gone.
  await notifyDataErased(
    request.emailAtRequest,
    subject.emailConfirmed ? [] : NOT_COVERED_UNVERIFIED
  );
  return { status: "DONE" };
}

/**
 * A photo upload link issued just before an erasure still works for a few minutes, and an upload that
 * is never confirmed leaves no trace in the database. So the folders are emptied once more a short
 * while after. A failure is tried again on the next scheduled run.
 */
export async function recheckErasedFolders(
  deps: ErasureDeps = defaultErasureDeps
): Promise<number> {
  const due = await prisma.dataRequest.findMany({
    where: {
      type: "ERASE",
      status: "DONE",
      doneAt: {
        lte: new Date(deps.now().getTime() - ERASURE_RECHECK_AFTER_MS),
      },
      resultJson: { path: ["recheck"], equals: true },
    },
    select: { id: true, resultJson: true },
    orderBy: { doneAt: "asc" },
    take: ERASURE_RECHECK_BATCH,
  });
  let done = 0;
  for (const { id, resultJson } of due) {
    const { sessionIds, ...result } = resultJson as Prisma.JsonObject;
    try {
      let late = 0;
      for (const sessionId of sessionIds as string[]) {
        late += await deletePrefix("private", `sessions/${sessionId}/`);
        late += await deletePrefix("public", `sessions/${sessionId}/`);
      }
      await prisma.dataRequest.update({
        where: { id },
        data: { resultJson: { ...result, recheck: false, lateFiles: late } },
      });
      done += 1;
    } catch (err) {
      logger.error({ err, requestId: id }, "[Data requests] recheck failed");
    }
  }
  return done;
}

/** The scheduled step: runs the erasures whose waiting period has ended. */
export async function sweepDataErasure(
  deps: ErasureDeps = defaultErasureDeps
): Promise<number> {
  const now = deps.now();
  const due = await prisma.dataRequest.findMany({
    where: {
      type: "ERASE",
      runAfter: { lte: now },
      OR: [
        { status: { in: ["SCHEDULED", "WAITING"] } },
        { status: "FAILED", attempts: { lt: ERASURE_MAX_ATTEMPTS } },
        {
          attempts: { lt: ERASURE_MAX_ATTEMPTS },
          status: "RUNNING",
          runStartedAt: { lt: new Date(now.getTime() - ERASURE_STALE_RUN_MS) },
        },
      ],
    },
    select: { id: true },
    orderBy: { updatedAt: "asc" },
    take: ERASURE_SWEEP_BATCH,
  });
  let done = 0;
  let failed = 0;
  for (const { id } of due) {
    try {
      const outcome = await runErasure(id, deps);
      if (outcome.status === "DONE") done += 1;
      if (outcome.status === "FAILED") failed += 1;
    } catch (err) {
      // Cancelled or refused since it was listed: nothing to do.
      if (!(err instanceof ConflictError)) {
        failed += 1;
        logger.error({ err, requestId: id }, "[Data requests] erasure failed");
      }
    }
  }
  if (failed > 0) {
    throw new Error(`[Data requests] ${failed} erasure(s) failed`);
  }
  return done;
}
