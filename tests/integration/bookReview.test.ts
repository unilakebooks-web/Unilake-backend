// Book reviews by buyers, through the real application and the test database: only the session lookup is faked.
// The review link, one review per order, the minimum stars on the public list, the admin rules and the cache.
import "../setup/env.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";

vi.mock("../../src/jobs/queues.js", () => ({
  sdGenerationQueue: { addBulk: vi.fn(), getJob: vi.fn() },
  shiprocketQueue: { add: vi.fn() },
  pdfCompilationQueue: { add: vi.fn() },
}));
vi.mock("../../src/lib/auth.js", () => ({
  auth: {
    handler: vi.fn(async () => new Response(null, { status: 404 })),
    api: {
      getSession: vi.fn(async ({ headers }: { headers: Headers }) => {
        const role = headers.get("x-test-role");
        if (!role || role === "none") return null;
        return {
          session: { id: "session-1" },
          user: {
            id: "vte-bookrev-admin",
            email: "admin@vitest-bookrev.test",
            role,
          },
        };
      }),
    },
  },
}));

import app from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createReviewLink } from "../../src/services/bookReview.service.js";
import { REVIEW_LINK_INVALID_MESSAGE } from "../../src/config/reviews.js";

const MARK = "vte-bookrev";
const EMAIL = "buyer@vitest-bookrev.test";
let server: http.Server;
let port = 0;
let comicId = "";

type Res = { status: number; headers: http.IncomingHttpHeaders; json: any };
function call(
  method: string,
  path: string,
  opts: { headers?: Record<string, string>; body?: unknown } = {}
): Promise<Res> {
  return new Promise((resolve, reject) => {
    const body =
      opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: {
          ...(body ? { "content-type": "application/json" } : {}),
          ...opts.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: unknown = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* no body */
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, json });
        });
      }
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}
const admin = { "x-test-role": "ADMIN", origin: "http://localhost:3000" };
const sub = { "x-test-role": "SUB_ADMIN", origin: "http://localhost:3000" };
const tokenOf = (url: string) =>
  decodeURIComponent(url.slice(url.lastIndexOf("/") + 1));

async function order(shippingName: string) {
  const session = await prisma.orderSession.create({
    data: {
      comicId,
      status: "PAID_PAGES_READY",
      expiresAt: new Date(Date.now() + 86400000),
      childName: "Aarav",
      notificationEmail: EMAIL,
      shippingName,
    },
  });
  await prisma.order.create({
    data: {
      orderSessionId: session.id,
      amount: "499.00",
      currency: "INR",
      countryCode: "IN",
      coverType: "HARDCOVER",
      status: "DELIVERED",
      shippingName,
      deliveredAt: new Date(Date.now() - 8 * 86400000),
    },
  });
  return {
    sessionId: session.id,
    token: tokenOf(await createReviewLink(session.id)),
  };
}

async function cleanup() {
  const sessions = await prisma.orderSession.findMany({
    where: { notificationEmail: EMAIL },
    select: { id: true },
  });
  const ids = sessions.map((s) => s.id);
  await prisma.bookReview.deleteMany({
    where: { orderSessionId: { in: ids } },
  });
  await prisma.bookReviewLink.deleteMany({
    where: { orderSessionId: { in: ids } },
  });
  await prisma.order.deleteMany({ where: { orderSessionId: { in: ids } } });
  await prisma.orderSession.deleteMany({ where: { id: { in: ids } } });
  await prisma.comic.deleteMany({ where: { title: { startsWith: MARK } } });
}

beforeAll(async () => {
  await cleanup();
  comicId = (
    await prisma.comic.create({
      data: {
        title: `${MARK} Pirate Island`,
        pageCount: 3,
        freePreviewPages: 2,
        status: "PUBLISHED",
        coverThumbnailUrls: ["https://img.vitest.test/cover.webp"],
      },
    })
  ).id;
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  await cleanup();
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

describe("book reviews, end to end", () => {
  it("the whole path: link, review, one per order, approval, minimum stars, hide", async () => {
    const five = await order("Priya Sharma");
    const two = await order("Meera Rao");

    const info = await call("GET", `/api/public/review-link/${five.token}`);
    expect(info.status).toBe(200);
    expect(info.json.data).toEqual({
      bookTitle: `${MARK} Pirate Island`,
      coverUrl: "https://img.vitest.test/cover.webp",
      displayName: "Priya",
    });
    expect(info.headers["cache-control"]).toBe("no-store");
    expect(info.headers["referrer-policy"]).toBe("no-referrer");
    expect(JSON.stringify(info.json)).not.toContain("Aarav");

    const bad = await call("POST", `/api/public/review-link/${five.token}`, {
      body: { rating: 7, text: "x" },
    });
    expect(bad.status).toBe(400);

    const sent = await call("POST", `/api/public/review-link/${five.token}`, {
      body: {
        rating: 5,
        text: "<b>We love</b> this book!",
        status: "PUBLISHED",
        displayName: "Evil",
      },
    });
    expect(sent.status).toBe(201);
    expect(sent.json.data).toEqual({ status: "PENDING" });
    const stored = await prisma.bookReview.findUniqueOrThrow({
      where: { orderSessionId: five.sessionId },
    });
    expect(stored).toMatchObject({
      status: "PENDING",
      displayName: "Priya",
      text: "We love this book!",
      comicId,
    });

    // used link, a second link of the same order, and an unknown link all answer the same
    const second = tokenOf(await createReviewLink(five.sessionId));
    for (const t of [five.token, second, "Z".repeat(32)]) {
      for (const res of [
        await call("GET", `/api/public/review-link/${t}`),
        await call("POST", `/api/public/review-link/${t}`, {
          body: { rating: 5, text: "Once more, please" },
        }),
      ]) {
        expect(res.status).toBe(404);
        expect(res.json.error.message).toBe(REVIEW_LINK_INVALID_MESSAGE);
      }
    }
    expect(
      await prisma.bookReview.count({
        where: { orderSessionId: five.sessionId },
      })
    ).toBe(1);

    await call("POST", `/api/public/review-link/${two.token}`, {
      body: { rating: 2, text: "Not for us, sorry." },
    });

    // nothing is public until an admin approves
    const listUrl = `/api/public/comics/${comicId}/book-reviews`;
    expect((await call("GET", listUrl)).json.data).toEqual({
      reviews: [],
      count: 0,
      average: null,
    });

    // admin: master only
    expect((await call("GET", "/api/admin/book-reviews")).status).toBe(401);
    expect(
      (await call("GET", "/api/admin/book-reviews", { headers: sub })).status
    ).toBe(403);
    const all = await call(
      "GET",
      `/api/admin/book-reviews?comicId=${comicId}`,
      { headers: admin }
    );
    expect(all.status).toBe(200);
    expect(all.json.data.reviews.map((r: any) => r.rating).sort()).toEqual([
      2, 5,
    ]);
    const rows = Object.fromEntries(
      all.json.data.reviews.map((r: any) => [r.rating, r.id])
    );
    const onlyTwo = await call(
      "GET",
      `/api/admin/book-reviews?comicId=${comicId}&rating=2`,
      { headers: admin }
    );
    expect(onlyTwo.json.data.reviews).toHaveLength(1);

    const publish = (id: string) =>
      call("PATCH", `/api/admin/book-reviews/${id}/status`, {
        headers: admin,
        body: { status: "PUBLISHED" },
      });
    expect((await publish(rows[5])).status).toBe(200);
    // the public answer was cached above, and the admin write cleared it
    let pub = (await call("GET", listUrl)).json.data;
    expect(pub.reviews.map((r: any) => [r.rating, r.displayName])).toEqual([
      [5, "Priya"],
    ]);
    expect(pub).toMatchObject({ count: 1, average: 5 });
    expect(JSON.stringify(pub)).not.toMatch(/orderSession|Aarav|status/);

    // a published 2 star review is kept and shown to the admin, but not on the website
    expect((await publish(rows[2])).status).toBe(200);
    pub = (await call("GET", listUrl)).json.data;
    expect(pub.reviews.map((r: any) => r.rating)).toEqual([5]);
    const seen = await call(
      "GET",
      `/api/admin/book-reviews?comicId=${comicId}&status=PUBLISHED`,
      { headers: admin }
    );
    expect(
      seen.json.data.reviews.map((r: any) => [r.rating, r.visibleOnSite]).sort()
    ).toEqual([
      [2, false],
      [5, true],
    ]);
    expect(
      (await prisma.bookReview.findUniqueOrThrow({ where: { id: rows[2] } }))
        .rating
    ).toBe(2);

    const hide = await call(
      "PATCH",
      `/api/admin/book-reviews/${rows[5]}/status`,
      {
        headers: admin,
        body: { status: "HIDDEN" },
      }
    );
    expect(hide.status).toBe(200);
    expect((await call("GET", listUrl)).json.data.reviews).toEqual([]);

    expect(
      (
        await call("PATCH", `/api/admin/book-reviews/${rows[5]}/status`, {
          headers: admin,
          body: { status: "PENDING" },
        })
      ).status
    ).toBe(400);
    expect(
      (
        await call("DELETE", `/api/admin/book-reviews/${rows[2]}`, {
          headers: admin,
        })
      ).status
    ).toBe(204);
    expect(
      (
        await call("DELETE", `/api/admin/book-reviews/${rows[2]}`, {
          headers: admin,
        })
      ).status
    ).toBe(404);
  });

  it("an expired link and a made-up book id are answered plainly", async () => {
    const o = await order("Neha Gupta");
    await prisma.bookReviewLink.updateMany({
      where: { orderSessionId: o.sessionId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const res = await call("GET", `/api/public/review-link/${o.token}`);
    expect(res.status).toBe(404);
    expect(res.json.error.message).toBe(REVIEW_LINK_INVALID_MESSAGE);
    expect(
      (await call("GET", "/api/public/comics/not-a-book/book-reviews")).json
        .data
    ).toEqual({
      reviews: [],
      count: 0,
      average: null,
    });
  });
});
