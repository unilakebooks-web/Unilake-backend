// A fixed set of books for the session read that the customer's screen polls. Every id, date and
// token is fixed, so the response for each book is the same on every run and can be compared with
// a stored copy. Used by tests/integration/sessionPoll.test.ts and by hand-run measurements.
import { prisma } from "../../src/lib/prisma.js";

const FAR = new Date("2099-01-01T00:00:00.000Z");
const PAST = new Date("2020-01-01T00:00:00.000Z");
const STAMP = new Date("2026-01-01T10:00:00.000Z");

const id = (n: number) =>
  `00000000-0000-4000-8a00-${String(n).padStart(12, "0")}`;

export const POLL_IDS = {
  userOwner: "pollseed-owner",
  userOther: "pollseed-other",
  userStaff: "pollseed-staff",
  comic: id(1),
  comic2: id(2),
  coupon: id(3),
  // The books, one per state the screen polls in.
  generatingPreview: id(100),
  previewReady: id(101),
  generatingPaid: id(102),
  paidReady: id(103),
  boughtPreview: id(104),
  anonymous: id(105),
  cancelled: id(106),
  expired: id(107),
  extraRefund: id(108),
  deletedFiles: id(109),
  awaitingPayment: id(110),
  missing: id(999),
} as const;

const pageId = (comic: number, n: number) => id(comic * 1000 + n);
const URL = (s: string) => `https://files.example.test/${s}`;

const SESSION_IDS = [
  POLL_IDS.generatingPreview,
  POLL_IDS.previewReady,
  POLL_IDS.generatingPaid,
  POLL_IDS.paidReady,
  POLL_IDS.boughtPreview,
  POLL_IDS.anonymous,
  POLL_IDS.cancelled,
  POLL_IDS.expired,
  POLL_IDS.extraRefund,
  POLL_IDS.deletedFiles,
  POLL_IDS.awaitingPayment,
];
const USER_IDS = [POLL_IDS.userOwner, POLL_IDS.userOther, POLL_IDS.userStaff];
const COMIC_IDS = [POLL_IDS.comic, POLL_IDS.comic2];

/** Removes every row the seed made. Safe to call when nothing is there. */
export async function removePollSeed() {
  await prisma.extraPaymentRefund.deleteMany({
    where: { orderId: { in: SESSION_IDS.map((s) => `${s}-order`) } },
  });
  await prisma.paidPreviewRefund.deleteMany({
    where: { paidPreview: { orderSessionId: { in: SESSION_IDS } } },
  });
  await prisma.orderRefund.deleteMany({
    where: { order: { orderSessionId: { in: SESSION_IDS } } },
  });
  await prisma.couponRedemption.deleteMany({
    where: { order: { orderSessionId: { in: SESSION_IDS } } },
  });
  await prisma.order.deleteMany({
    where: { orderSessionId: { in: SESSION_IDS } },
  });
  await prisma.paidPreview.deleteMany({
    where: { orderSessionId: { in: SESSION_IDS } },
  });
  await prisma.orderSession.deleteMany({ where: { id: { in: SESSION_IDS } } });
  await prisma.coupon.deleteMany({ where: { id: POLL_IDS.coupon } });
  await prisma.page.deleteMany({ where: { comicId: { in: COMIC_IDS } } });
  await prisma.comic.deleteMany({ where: { id: { in: COMIC_IDS } } });
  await prisma.user.deleteMany({ where: { id: { in: USER_IDS } } });
}

const versionData = (
  sessionId: string,
  comic: number,
  n: number,
  status: "QUEUED" | "GENERATING_SD" | "SD_READY" | "FAILED",
  variantIndex = 0
) => ({
  id: id(
    900000 +
      Number(sessionId.slice(-3)) * 1000 +
      comic * 100 +
      n * 10 +
      variantIndex
  ),
  orderSessionId: sessionId,
  pageId: pageId(comic, n),
  variantIndex,
  status,
  retryCount: status === "FAILED" ? 1 : 0,
  isSelected: variantIndex === 0 && status === "SD_READY",
  errorMessage: status === "FAILED" ? "stand-in failure" : null,
  finalImageUrl: status === "SD_READY" ? URL(`final-${sessionId}-${n}`) : null,
  displayImageUrl:
    status === "SD_READY" ? URL(`display-${sessionId}-${n}`) : null,
  createdAt: STAMP,
  updatedAt: STAMP,
});

/** Creates the books. Removes an earlier copy first. */
export async function makePollSeed() {
  await removePollSeed();

  for (const userId of USER_IDS) {
    await prisma.user.create({
      data: {
        id: userId,
        name: userId,
        email: `${userId}@example.test`,
        createdAt: STAMP,
        updatedAt: STAMP,
      },
    });
  }

  // Comic 1: six pages, the first two free. Comic 2: three pages, one free.
  for (const [comic, comicId, count, free] of [
    [1, POLL_IDS.comic, 6, 2],
    [2, POLL_IDS.comic2, 3, 1],
  ] as const) {
    await prisma.comic.create({
      data: {
        id: comicId,
        title: `Poll seed comic ${comic}`,
        pageCount: count,
        freePreviewPages: free,
        coverThumbnailUrls: [URL(`cover-${comic}`)],
        status: "UNPUBLISHED",
      },
    });
    for (let n = 1; n <= count; n++) {
      await prisma.page.create({
        data: {
          id: pageId(comic, n),
          comicId,
          pageNumber: n,
          isPreviewPage: n <= free,
          hasFace: n % 2 === 1,
          artworkUrl: URL(`art-${comic}-${n}`),
          artworkWidth: 2000,
          artworkHeight: 1455,
          createdAt: STAMP,
          updatedAt: STAMP,
        },
      });
    }
  }

  await prisma.coupon.create({
    data: {
      id: POLL_IDS.coupon,
      code: "POLLSEED10",
      name: "Poll seed offer",
      discountType: "PERCENT",
      percentOff: 10,
      createdById: POLL_IDS.userStaff,
      updatedById: POLL_IDS.userStaff,
    },
  });

  const session = async (
    sessionId: string,
    comic: number,
    data: Record<string, unknown>
  ) => {
    const count = comic === 1 ? 6 : 3;
    const free = comic === 1 ? 2 : 1;
    await prisma.orderSession.create({
      data: {
        id: sessionId,
        comicId: comic === 1 ? POLL_IDS.comic : POLL_IDS.comic2,
        wsRoomToken: `token-${sessionId}`,
        childName: `Child ${sessionId.slice(-3)}`,
        age: 6,
        birthMonth: "March",
        pronounKey: "SHE",
        coverType: "SOFTCOVER",
        notificationEmail: `${sessionId.slice(-3)}@example.test`,
        bestPhotoUrl: `sessions/${sessionId}/photo.jpg`,
        shippingName: "Seed Name",
        shippingLine1: "1 Seed Street",
        shippingCity: "Seedville",
        shippingState: "SD",
        shippingZip: "560001",
        shippingCountry: "IN",
        shippingPhone: "9000000000",
        createdAt: STAMP,
        updatedAt: STAMP,
        expiresAt: FAR,
        sessionPages: {
          create: Array.from({ length: count }, (_, i) => ({
            pageId: pageId(comic, i + 1),
            isPreviewPage: i + 1 <= free,
          })),
        },
        ...data,
      } as never,
    });
  };

  const order = async (
    sessionId: string,
    status: "CREATED" | "PAID" | "GENERATED" | "CANCELLED",
    extra: Record<string, unknown> = {}
  ) =>
    prisma.order.create({
      data: {
        id: `${sessionId}-order`,
        orderSessionId: sessionId,
        amount: 899,
        currency: "INR",
        countryCode: "IN",
        coverType: "SOFTCOVER",
        status,
        createdAt: STAMP,
        updatedAt: STAMP,
        ...extra,
      } as never,
    });

  const versions = (rows: ReturnType<typeof versionData>[]) =>
    prisma.pageVersion.createMany({ data: rows });

  // 1. Free pages being made.
  await session(POLL_IDS.generatingPreview, 1, {
    userId: POLL_IDS.userOwner,
    status: "GENERATING_PREVIEW",
  });
  await versions([
    versionData(POLL_IDS.generatingPreview, 1, 1, "SD_READY"),
    versionData(POLL_IDS.generatingPreview, 1, 2, "GENERATING_SD"),
    versionData(POLL_IDS.generatingPreview, 1, 3, "QUEUED"),
  ]);

  // 2. Preview ready, same owner and comic as a bought preview below (credit and move).
  await session(POLL_IDS.previewReady, 1, {
    userId: POLL_IDS.userOwner,
    status: "PREVIEW_READY",
  });
  await versions([
    versionData(POLL_IDS.previewReady, 1, 1, "SD_READY"),
    versionData(POLL_IDS.previewReady, 1, 2, "SD_READY"),
    versionData(POLL_IDS.previewReady, 1, 2, "SD_READY", 1),
    versionData(POLL_IDS.previewReady, 1, 3, "FAILED"),
  ]);

  // 3. Paid, pages being made, with a coupon.
  await session(POLL_IDS.generatingPaid, 1, {
    userId: POLL_IDS.userOwner,
    status: "GENERATING_PAID",
  });
  await order(POLL_IDS.generatingPaid, "PAID", {
    couponCode: "POLLSEED10",
    listAmount: 999,
    discountAmount: 100,
    razorpayOrderId: "order_pollseed_3",
    razorpayPaymentId: "pay_pollseed_3",
  });
  await prisma.couponRedemption.create({
    data: {
      couponId: POLL_IDS.coupon,
      orderId: `${POLL_IDS.generatingPaid}-order`,
      userId: POLL_IDS.userOwner,
      status: "REDEEMED",
      discountAmount: 100,
      createdAt: STAMP,
    },
  });
  await versions([
    versionData(POLL_IDS.generatingPaid, 1, 1, "SD_READY"),
    versionData(POLL_IDS.generatingPaid, 1, 2, "SD_READY"),
    versionData(POLL_IDS.generatingPaid, 1, 3, "GENERATING_SD"),
    versionData(POLL_IDS.generatingPaid, 1, 4, "QUEUED"),
    versionData(POLL_IDS.generatingPaid, 1, 5, "QUEUED"),
    versionData(POLL_IDS.generatingPaid, 1, 6, "FAILED"),
  ]);

  // 4. Paid and every page ready, another owner.
  await session(POLL_IDS.paidReady, 2, {
    userId: POLL_IDS.userOther,
    status: "PAID_PAGES_READY",
  });
  await order(POLL_IDS.paidReady, "GENERATED", {
    razorpayOrderId: "order_pollseed_4",
    razorpayPaymentId: "pay_pollseed_4",
  });
  await versions([
    versionData(POLL_IDS.paidReady, 2, 1, "SD_READY"),
    versionData(POLL_IDS.paidReady, 2, 2, "SD_READY"),
    versionData(POLL_IDS.paidReady, 2, 3, "SD_READY"),
  ]);

  // 5. A book with a bought preview (two extra pages unlocked).
  await session(POLL_IDS.boughtPreview, 1, {
    userId: POLL_IDS.userOwner,
    status: "PREVIEW_READY",
    childName: "Bought Child",
  });
  await prisma.paidPreview.create({
    data: {
      orderSessionId: POLL_IDS.boughtPreview,
      userId: POLL_IDS.userOwner,
      comicId: POLL_IDS.comic,
      status: "PAID",
      fee: 49,
      softcoverAdjustment: 100,
      hardcoverAdjustment: 150,
      pageIds: [pageId(1, 3), pageId(1, 4)],
      razorpayOrderId: "order_pollseed_5",
      razorpayPaymentId: "pay_pollseed_5",
      paidAt: STAMP,
      expiresAt: FAR,
      createdAt: STAMP,
      updatedAt: STAMP,
    },
  });
  await versions([
    versionData(POLL_IDS.boughtPreview, 1, 1, "SD_READY"),
    versionData(POLL_IDS.boughtPreview, 1, 2, "SD_READY"),
    versionData(POLL_IDS.boughtPreview, 1, 3, "SD_READY"),
    versionData(POLL_IDS.boughtPreview, 1, 4, "FAILED"),
  ]);

  // 6. Nobody signed in.
  await session(POLL_IDS.anonymous, 2, {
    userId: null,
    status: "PREVIEW_READY",
  });
  await versions([
    versionData(POLL_IDS.anonymous, 2, 1, "SD_READY"),
    versionData(POLL_IDS.anonymous, 2, 2, "SD_READY"),
  ]);

  // 7. Cancelled book with a refund and a refunded preview purchase.
  await session(POLL_IDS.cancelled, 1, {
    userId: POLL_IDS.userOther,
    status: "PAID_PAGES_READY",
  });
  await order(POLL_IDS.cancelled, "CANCELLED", {
    razorpayOrderId: "order_pollseed_7",
    razorpayPaymentId: "pay_pollseed_7",
    refundedAmount: 899,
  });
  await prisma.orderRefund.create({
    data: {
      orderId: `${POLL_IDS.cancelled}-order`,
      razorpayPaymentId: "pay_pollseed_7",
      amount: 899,
      currency: "INR",
      status: "PROCESSED",
      source: "ADMIN",
      createdAt: STAMP,
    },
  });
  await prisma.paidPreview.create({
    data: {
      orderSessionId: POLL_IDS.cancelled,
      userId: POLL_IDS.userOther,
      comicId: POLL_IDS.comic,
      status: "REFUNDED",
      fee: 49,
      softcoverAdjustment: 100,
      hardcoverAdjustment: 150,
      pageIds: [pageId(1, 3)],
      razorpayOrderId: "order_pollseed_7p",
      razorpayPaymentId: "pay_pollseed_7p",
      paidAt: STAMP,
      expiresAt: FAR,
      refundedAt: STAMP,
      createdAt: STAMP,
      updatedAt: STAMP,
    },
  });
  await prisma.paidPreviewRefund.create({
    data: {
      paidPreviewId: (
        await prisma.paidPreview.findUniqueOrThrow({
          where: { orderSessionId: POLL_IDS.cancelled },
        })
      ).id,
      razorpayPaymentId: "pay_pollseed_7p",
      razorpayOrderId: "order_pollseed_7p",
      amount: 4900,
      currency: "INR",
      status: "PROCESSED",
      createdAt: STAMP,
    },
  });
  await versions([
    versionData(POLL_IDS.cancelled, 1, 1, "SD_READY"),
    versionData(POLL_IDS.cancelled, 1, 3, "SD_READY"),
  ]);

  // 8. Unpaid and past its expiry.
  await session(POLL_IDS.expired, 1, {
    userId: POLL_IDS.userOwner,
    status: "PREVIEW_READY",
    expiresAt: PAST,
  });
  await versions([versionData(POLL_IDS.expired, 1, 1, "SD_READY")]);

  // 9. Unpaid order whose price changed during checkout, so a stray payment was sent back.
  await session(POLL_IDS.extraRefund, 2, {
    userId: POLL_IDS.userStaff,
    status: "AWAITING_PAYMENT",
  });
  await order(POLL_IDS.extraRefund, "CREATED", {
    razorpayOrderId: "order_pollseed_9",
    supersededRazorpayOrderIds: ["order_pollseed_9_old"],
  });
  await prisma.extraPaymentRefund.create({
    data: {
      orderId: `${POLL_IDS.extraRefund}-order`,
      razorpayPaymentId: "pay_pollseed_9",
      razorpayOrderId: "order_pollseed_9_old",
      amount: 89900,
      currency: "INR",
      status: "PROCESSED",
      createdAt: STAMP,
    },
  });
  await versions([versionData(POLL_IDS.extraRefund, 2, 1, "SD_READY")]);

  // 10. Files deleted while unpaid.
  await session(POLL_IDS.deletedFiles, 2, {
    userId: POLL_IDS.userOther,
    status: "PREVIEW_READY",
    filesDeletedAt: STAMP,
    photoDeletedAt: STAMP,
  });

  // 11. Order created, waiting for payment.
  await session(POLL_IDS.awaitingPayment, 2, {
    userId: POLL_IDS.userStaff,
    status: "AWAITING_PAYMENT",
  });
  await order(POLL_IDS.awaitingPayment, "CREATED", {
    razorpayOrderId: "order_pollseed_11",
    previewAdvance: 0,
  });
  await versions([
    versionData(POLL_IDS.awaitingPayment, 2, 1, "SD_READY"),
    versionData(POLL_IDS.awaitingPayment, 2, 2, "SD_READY"),
  ]);
}
