// Integration tests for the admin's funnel counts: each book counts up to the
// furthest step there is evidence for, sample books are left out and the date
// range goes by the day the book was started. They run against the Neon TEST
// branch only: the setup import below refuses any other database.
import "../setup/env.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma.js";
import {
  funnelSince,
  getFunnelStats,
} from "../../src/services/funnel.service.js";

const MARK = "__vitest_funnel__";
const RUN = Math.random().toString(36).slice(2, 8);

let comicId = "";
let pageId = "";
let userId = "";

type Book = {
  photo?: boolean;
  version?: "QUEUED" | "SD_READY";
  signedIn?: boolean;
  delivery?: boolean;
  order?: "CREATED" | "PAID" | "CANCELLED" | "DELIVERED";
  cancelledAt?: Date;
  sample?: boolean;
  createdAt?: Date;
};

async function book(b: Book) {
  const session = await prisma.orderSession.create({
    data: {
      comicId,
      userId: b.signedIn ? userId : null,
      rawPhotoUrls: b.photo ? ["test/photo.jpg"] : [],
      shippingName: b.delivery ? MARK : null,
      isSample: b.sample ?? false,
      expiresAt: new Date(Date.now() + 60_000),
      ...(b.createdAt && { createdAt: b.createdAt }),
      sessionPages: { create: [{ pageId, isPreviewPage: true }] },
      ...(b.version && {
        pageVersions: { create: [{ pageId, status: b.version }] },
      }),
    },
  });

  if (b.order) {
    const delivered = b.order === "DELIVERED" ? new Date() : null;
    await prisma.order.create({
      data: {
        orderSessionId: session.id,
        amount: 100,
        currency: "INR",
        countryCode: "IN",
        coverType: "SOFTCOVER",
        status: b.order,
        shippedAt: delivered,
        deliveredAt: delivered,
        cancelledAt: b.cancelledAt ?? null,
      },
    });
  }
}

async function cleanUp() {
  const where = { comic: { title: { startsWith: MARK } } };
  await prisma.order.deleteMany({ where: { orderSession: where } });
  await prisma.orderSession.deleteMany({ where });
  await prisma.page.deleteMany({ where });
  await prisma.comic.deleteMany({ where: { title: { startsWith: MARK } } });
  await prisma.user.deleteMany({ where: { name: { startsWith: MARK } } });
}

const mine = async (range: "7d" | "30d" | "all") =>
  (await getFunnelStats(range)).comics.find((c) => c.comicId === comicId);

beforeAll(async () => {
  await cleanUp();
  const comic = await prisma.comic.create({
    data: {
      title: `${MARK} ${RUN}`,
      pageCount: 1,
      freePreviewPages: 1,
      status: "DRAFT",
    },
  });
  comicId = comic.id;
  const page = await prisma.page.create({
    data: {
      comicId,
      pageNumber: 1,
      artworkWidth: 100,
      artworkHeight: 100,
      isPreviewPage: true,
    },
  });
  pageId = page.id;
  const user = await prisma.user.create({
    data: {
      id: `${MARK}${RUN}`,
      name: `${MARK} ${RUN}`,
      email: `${MARK}${RUN}@example.com`,
    },
  });
  userId = user.id;

  await book({});
  await book({ signedIn: true }); // signed in from the start, nothing else
  await book({ photo: true });
  await book({ photo: true, version: "QUEUED" });
  await book({ photo: true, version: "SD_READY" });
  await book({ photo: true, version: "SD_READY", signedIn: true });
  await book({ signedIn: true, delivery: true }); // photo and preview since removed
  await book({ signedIn: true, order: "CREATED" });
  await book({ signedIn: true, order: "CANCELLED" });
  await book({ signedIn: true, order: "PAID" });
  // Paid, then cancelled by an admin: still counts as paid.
  await book({ signedIn: true, order: "CANCELLED", cancelledAt: new Date() });
  await book({ signedIn: true, order: "DELIVERED" });
  await book({ sample: true, photo: true });
  await book({ createdAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000) });
});

afterAll(async () => {
  await cleanUp();
  await prisma.$disconnect();
});

describe("getFunnelStats", () => {
  it("counts each book up to the furthest step it reached", async () => {
    expect(await mine("7d")).toMatchObject({
      started: 12,
      photoUploaded: 10,
      previewRequested: 9,
      previewProduced: 8,
      signedIn: 7,
      deliveryFilled: 6,
      checkoutStarted: 5,
      paid: 3,
      shipped: 1,
      delivered: 1,
    });
  });

  it("includes an older book only when the range reaches it", async () => {
    expect((await mine("30d"))?.started).toBe(12);
    expect((await mine("all"))?.started).toBe(13);
  });
});

describe("funnelSince", () => {
  it("starts at midnight in India, counting today", () => {
    // 20:00 UTC on 10 May is already 11 May in India.
    const now = new Date("2026-05-10T20:00:00Z");
    expect(funnelSince("7d", now)?.toISOString()).toBe(
      "2026-05-04T18:30:00.000Z"
    );
    expect(funnelSince("all", now)).toBeNull();
  });
});
