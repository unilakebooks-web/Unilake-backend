import { prisma } from "../lib/prisma.js";
import { getSignedDownloadUrl } from "../lib/r2.js";
import { isInSessionFolder } from "../utils/deletionKeys.js";
import {
  EXPORT_LINK_SECONDS,
  NOT_COVERED_UNVERIFIED,
} from "../config/dataRequests.js";
import {
  findContactEnquiryIds,
  findSubjectSessionIds,
  subjectAddresses,
  type DataSubject,
} from "./dataSubject.service.js";
import { fromSmallestUnit } from "./refund.service.js";
import { hidesPage } from "../utils/paidPreview.js";

// The copy of a person's data. Field by field on purpose: internal ids of staff, tokens, password
// hashes and stored provider messages must never come along because a column was added.

const money = (value: { toString(): string } | null) =>
  value === null ? null : value.toString();

export async function buildDataExport(subject: DataSubject, now = new Date()) {
  const userId = subject.userId;
  const sessionIds = await findSubjectSessionIds(subject);
  const addresses = await subjectAddresses(subject);

  const account = userId
    ? await prisma.user.findUnique({
        where: { id: userId },
        select: {
          name: true,
          email: true,
          createdAt: true,
          accounts: { select: { providerId: true } },
        },
      })
    : null;
  const savedAddresses = userId
    ? await prisma.savedAddress.findMany({
        where: { userId },
        select: {
          label: true,
          name: true,
          line1: true,
          line2: true,
          city: true,
          state: true,
          zip: true,
          country: true,
          phone: true,
        },
      })
    : [];
  const sessions = await prisma.orderSession.findMany({
    where: { id: { in: sessionIds } },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      createdAt: true,
      status: true,
      childName: true,
      age: true,
      birthMonth: true,
      pronounKey: true,
      coverType: true,
      notificationEmail: true,
      shippingName: true,
      shippingLine1: true,
      shippingLine2: true,
      shippingCity: true,
      shippingState: true,
      shippingZip: true,
      shippingCountry: true,
      shippingPhone: true,
      photoDeletedAt: true,
      filesDeletedAt: true,
      rawPhotoUrls: true,
      comic: { select: { title: true } },
      pageVersions: {
        where: { status: "SD_READY" },
        select: { pageId: true, displayImageUrl: true, finalImageUrl: true },
      },
      sessionPages: { select: { pageId: true, isPreviewPage: true } },
      order: {
        select: {
          id: true,
          createdAt: true,
          status: true,
          amount: true,
          listAmount: true,
          discountAmount: true,
          currency: true,
          couponCode: true,
          billNumber: true,
          notificationEmail: true,
          shippingName: true,
          shippingLine1: true,
          shippingLine2: true,
          shippingCity: true,
          shippingState: true,
          shippingZip: true,
          shippingCountry: true,
          shippingPhone: true,
          courierName: true,
          awbNumber: true,
          deliveredAt: true,
          cancelledAt: true,
          refundedAmount: true,
          refunds: {
            select: { createdAt: true, status: true, amount: true, currency: true, processedAt: true },
          },
          webhookEvents: { select: { eventType: true, processedAt: true } },
        },
      },
    },
  });

  // Refunds of payments made on a replaced checkout are not linked to the order by a relation.
  const replacedPaymentRefunds = await prisma.extraPaymentRefund.findMany({
    where: { orderId: { in: sessions.flatMap((s) => (s.order ? [s.order.id] : [])) } },
    orderBy: { createdAt: "asc" },
    select: {
      orderId: true,
      razorpayPaymentId: true,
      amount: true,
      currency: true,
      status: true,
      createdAt: true,
      notifiedAt: true,
      closedAt: true,
    },
  });

  const previewPurchases = await prisma.paidPreview.findMany({
    where: {
      OR: [{ orderSessionId: { in: sessionIds } }, { movedFromSessionId: { in: sessionIds } }],
    },
    orderBy: { createdAt: "asc" },
    select: {
      orderSessionId: true,
      movedFromSessionId: true,
      pageIds: true,
      status: true,
      fee: true,
      paidAt: true,
      expiresAt: true,
      refundedAt: true,
      invoiceNumber: true,
      invoiceIssuedAt: true,
      buyerName: true,
      buyerState: true,
      notificationEmail: true,
      refunds: { select: { createdAt: true, status: true, amount: true, currency: true } },
    },
  });

  const books = [];
  for (const session of sessions) {
    const {
      rawPhotoUrls,
      photoDeletedAt,
      filesDeletedAt,
      pageVersions,
      sessionPages,
      order,
      comic,
      id,
      ...details
    } = session;
    const photoLinks = [];
    if (!photoDeletedAt) {
      for (const key of rawPhotoUrls) {
        if (!isInSessionFolder(id, key)) continue;
        photoLinks.push(await getSignedDownloadUrl(key, EXPORT_LINK_SECONDS));
      }
    }
    books.push({
      ...details,
      book: comic.title,
      paidPreview:
        previewPurchases
          .filter((p) => p.orderSessionId === id)
          .map(({ orderSessionId: _sessionId, pageIds: _pageIds, movedFromSessionId: _from, fee, refunds, ...purchase }) => ({
            ...purchase,
            fee: money(fee),
            refunds: refunds.map((r) => ({
              ...r,
              amount: money(fromSmallestUnit(r.amount, r.currency)),
            })),
          }))[0] ?? null,
      photoLinks,
      // Deleted files have no working address any more.
      pageImages: (filesDeletedAt ? [] : pageVersions).flatMap((v) => {
        // Only pages the customer may see on the site.
        const hidden = hidesPage(
          {
            pageId: v.pageId,
            isPreviewPage: !!sessionPages?.some((p) => p.pageId === v.pageId && p.isPreviewPage),
          },
          order,
          previewPurchases.find((p) => p.orderSessionId === id),
          previewPurchases.some((p) => p.movedFromSessionId === id)
        );
        const url = hidden ? null : (v.finalImageUrl ?? v.displayImageUrl);
        return url ? [url] : [];
      }),
      order: order
        ? {
            ...order,
            amount: money(order.amount),
            listAmount: money(order.listAmount),
            discountAmount: money(order.discountAmount),
            refundedAmount: money(order.refundedAmount ?? null),
            refunds: order.refunds?.map((r) => ({ ...r, amount: money(r.amount) })),
            replacedPaymentRefunds: replacedPaymentRefunds
              .filter((r) => r.orderId === order.id)
              .map(({ orderId: _orderId, amount, ...r }) => ({
                ...r,
                amount: money(fromSmallestUnit(amount, r.currency)),
              })),
            webhookEvents: undefined,
            paymentAndCourierEvents: order.webhookEvents,
          }
        : null,
    });
  }

  return {
    version: 1,
    generatedAt: now.toISOString(),
    photoLinksExpireAt: new Date(
      now.getTime() + EXPORT_LINK_SECONDS * 1000
    ).toISOString(),
    account: account
      ? {
          name: account.name,
          email: account.email,
          createdAt: account.createdAt,
          signInMethods: account.accounts.map((a) => a.providerId),
        }
      : null,
    savedAddresses,
    books,
    couponUses: userId
      ? (
          await prisma.couponRedemption.findMany({
            where: { userId },
            select: {
              createdAt: true,
              status: true,
              discountAmount: true,
              coupon: { select: { code: true } },
            },
          })
        ).map((row) => ({
          code: row.coupon.code,
          status: row.status,
          discountAmount: money(row.discountAmount),
          at: row.createdAt,
        }))
      : [],
    offersConsent: userId
      ? await prisma.marketingConsent.findUnique({
          where: { userId },
          select: { email: true, optedInAt: true, withdrawnAt: true },
        })
      : null,
    newsletterSignups: await prisma.newsletterSubscriber.findMany({
      where: { email: { in: addresses } },
      select: {
        email: true,
        status: true,
        consentedAt: true,
        sourcePage: true,
        wordingVersion: true,
        firstName: true,
        ageBand: true,
        createdAt: true,
      },
    }),
    stoppedEmails: await prisma.emailOptOut.findMany({
      where: { email: { in: addresses } },
      select: { email: true, createdAt: true },
    }),
    remindersSent: await prisma.reminderSend.findMany({
      where: {
        OR: [
          { orderSessionId: { in: sessionIds } },
          { email: { in: addresses } },
        ],
      },
      select: { kind: true, claimedAt: true, sentAt: true },
    }),
    contactMessages: await prisma.contactEnquiry.findMany({
      where: { id: { in: await findContactEnquiryIds(subject) } },
      select: {
        name: true,
        email: true,
        phone: true,
        message: true,
        createdAt: true,
      },
    }),
    bookReviews: (
      await prisma.bookReview.findMany({
        where: { orderSessionId: { in: sessionIds } },
        orderBy: { createdAt: "asc" },
        select: {
          rating: true,
          text: true,
          displayName: true,
          status: true,
          createdAt: true,
          comic: { select: { title: true } },
        },
      })
    ).map(({ comic, ...review }) => ({ book: comic.title, ...review })),
    // Said in the file itself, so a missing contact message is not read as "there is none".
    contactMessagesIncluded: subject.emailConfirmed,
    notCovered: subject.emailConfirmed ? [] : [...NOT_COVERED_UNVERIFIED],
  };
}
