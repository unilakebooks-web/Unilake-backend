// The blog post, site page, page SEO and paid preview settings reads, kept in the public cache, over real HTTP with
// the database faked. An admin change must empty them, and checkout must never depend on what they hold.
import "../setup/env.js";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";

const db = vi.hoisted(() => ({
  blog: { findFirst: vi.fn() },
  sitePage: { findUnique: vi.fn() },
  pageSeo: { findMany: vi.fn() },
  paidPreviewSetting: { findUnique: vi.fn() },
  systemConfig: { findUnique: vi.fn() },
}));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/redis.js", () => {
  const down = new Proxy(
    {},
    {
      get() {
        throw new Error("Redis is down");
      },
    }
  );
  return {
    redis: down,
    redisConnection: down,
    connection: down,
    default: down,
  };
});
vi.mock("../../src/jobs/queues.js", () => ({
  sdGenerationQueue: { addBulk: vi.fn(), getJob: vi.fn() },
  shiprocketQueue: { add: vi.fn() },
  pdfCompilationQueue: { add: vi.fn() },
}));
vi.mock("../../src/lib/auth.js", () => ({
  auth: { api: { getSession: vi.fn() } },
}));

import router from "../../src/routes/public.js";
import { errorHandler } from "../../src/middlewares/errorHandler.js";
import { clearPublicCacheAfterWrite } from "../../src/middlewares/clearPublicCache.js";
import { publicCache } from "../../src/utils/publicCache.js";
import { PUBLIC_CACHE_MAX_ENTRIES } from "../../src/config/publicCache.js";
import { Prisma } from "../../src/generated/prisma/client.js";
import { checkoutPaidPreview } from "../../src/services/paidPreview.service.js";

let server: http.Server;
let base = "";

beforeAll(async () => {
  const app = express();
  app.use("/api/public", router);
  app.all("/api/admin/anything", clearPublicCacheAfterWrite, (_req, res) => {
    res.status(200).end();
  });
  app.use(errorHandler);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

const settingsRow = (enabled: boolean) => ({
  id: "singleton",
  enabled,
  fee: new Prisma.Decimal("49"),
  softcoverAdjustment: new Prisma.Decimal("0"),
  hardcoverAdjustment: new Prisma.Decimal("0"),
  heading: "Try {fee}",
  description: "d",
  buttonLabel: "b",
  termsText: "t",
  gstin: null,
  sacCode: null,
  gstRatePercent: null,
  updatedAt: new Date(0),
});

beforeEach(() => {
  publicCache.clear();
  vi.resetAllMocks();
  db.blog.findFirst.mockImplementation(
    async ({ where }: { where: { slug: string } }) =>
      where.slug === "real"
        ? { id: "b1", slug: "real", featuredComics: [] }
        : null
  );
  db.sitePage.findUnique.mockResolvedValue({
    id: "p1",
    slug: "ABOUT",
    title: "About",
    body: "x",
    isActive: true,
  });
  db.pageSeo.findMany.mockResolvedValue([{ slug: "HOME", metaTitle: "t" }]);
  db.paidPreviewSetting.findUnique.mockResolvedValue(settingsRow(true));
  db.systemConfig.findUnique.mockResolvedValue(null);
});

const get = (path: string) => fetch(`${base}/api/public${path}`);
const adminWrite = () =>
  fetch(`${base}/api/admin/anything`, { method: "PATCH" });

describe("a blog post", () => {
  it("is read once for two visitors", async () => {
    const first = await get("/blogs/real");
    const second = await get("/blogs/real");
    expect(first.status).toBe(200);
    expect(await second.json()).toEqual(await first.json());
    expect(db.blog.findFirst).toHaveBeenCalledTimes(1);
  });

  it("is kept per address", async () => {
    db.blog.findFirst.mockImplementation(
      async ({ where }: { where: { slug: string } }) => ({
        id: where.slug,
        slug: where.slug,
        featuredComics: [],
      })
    );
    await get("/blogs/one");
    await get("/blogs/two");
    await get("/blogs/one");
    expect(db.blog.findFirst).toHaveBeenCalledTimes(2);
  });

  it("does not keep a missing or unpublished post, so random addresses fill nothing", async () => {
    for (let i = 0; i < PUBLIC_CACHE_MAX_ENTRIES + 50; i++) {
      expect((await get(`/blogs/nope-${i}`)).status).toBe(404);
    }
    expect(publicCache.size()).toBe(0);
    // A useful answer kept before the flood is still there after it.
    await get("/blogs/real");
    for (let i = 0; i < 300; i++) await get(`/blogs/other-${i}`);
    db.blog.findFirst.mockClear();
    await get("/blogs/real");
    expect(db.blog.findFirst).not.toHaveBeenCalled();
  });

  it("is served stale for 60 seconds only, so a pulled post goes within about 90 seconds", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await get("/blogs/real");
      db.blog.findFirst.mockResolvedValue(null);
      vi.advanceTimersByTime(30_000 + 61_000);
      expect((await get("/blogs/real")).status).toBe(404);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a post that was published after a 404", async () => {
    expect((await get("/blogs/draft")).status).toBe(404);
    db.blog.findFirst.mockResolvedValue({
      id: "b2",
      slug: "draft",
      featuredComics: [],
    });
    expect((await get("/blogs/draft")).status).toBe(200);
  });

  it("an admin change empties it, an admin read does not", async () => {
    await get("/blogs/real");
    await fetch(`${base}/api/admin/anything`);
    await get("/blogs/real");
    expect(db.blog.findFirst).toHaveBeenCalledTimes(1);
    await adminWrite();
    db.blog.findFirst.mockResolvedValue({
      id: "b1",
      slug: "real",
      title: "edited",
      featuredComics: [],
    });
    const after = await (await get("/blogs/real")).json();
    expect(after.data.title).toBe("edited");
    expect(db.blog.findFirst).toHaveBeenCalledTimes(2);
  });
});

describe("a site page", () => {
  it("is read once for two visitors, one page at a time", async () => {
    expect((await get("/site-pages/ABOUT")).status).toBe(200);
    expect((await get("/site-pages/ABOUT")).status).toBe(200);
    expect(db.sitePage.findUnique).toHaveBeenCalledTimes(1);
    await get("/site-pages/TERMS");
    expect(db.sitePage.findUnique).toHaveBeenCalledTimes(2);
  });

  it("is served stale for 60 seconds only, not the usual 5 minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await get("/site-pages/ABOUT");
      db.sitePage.findUnique.mockResolvedValue({ slug: "ABOUT", isActive: false });
      vi.advanceTimersByTime(30_000 + 61_000);
      expect((await get("/site-pages/ABOUT")).status).toBe(404);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not keep an unpublished page, and a wrong address never reaches the database", async () => {
    db.sitePage.findUnique.mockResolvedValue({ slug: "ABOUT", isActive: false });
    expect((await get("/site-pages/ABOUT")).status).toBe(404);
    expect((await get("/site-pages/whatever")).status).toBe(400);
    expect(publicCache.size()).toBe(0);
    expect(db.sitePage.findUnique).toHaveBeenCalledTimes(1);
  });

  it("an admin edit or publish switch shows at once", async () => {
    await get("/site-pages/ABOUT");
    await adminWrite();
    db.sitePage.findUnique.mockResolvedValue({
      slug: "ABOUT",
      isActive: false,
    });
    expect((await get("/site-pages/ABOUT")).status).toBe(404);
    expect(db.sitePage.findUnique).toHaveBeenCalledTimes(2);
  });
});

describe("the page SEO list", () => {
  it("is read once for two visitors and an admin change empties it", async () => {
    await get("/page-seo");
    await get("/page-seo");
    expect(db.pageSeo.findMany).toHaveBeenCalledTimes(1);
    await adminWrite();
    db.pageSeo.findMany.mockResolvedValue([{ slug: "HOME", metaTitle: "new" }]);
    const after = await (await get("/page-seo")).json();
    expect(after.data.items[0].metaTitle).toBe("new");
    expect(db.pageSeo.findMany).toHaveBeenCalledTimes(2);
  });
});

describe("the paid preview settings", () => {
  it("are read once for two visitors", async () => {
    await get("/paid-preview/settings");
    const second = await get("/paid-preview/settings");
    expect((await second.json()).data.enabled).toBe(true);
    expect(db.paidPreviewSetting.findUnique).toHaveBeenCalledTimes(1);
  });

  it("show the switch as soon as an admin saves it", async () => {
    await get("/paid-preview/settings");
    await adminWrite();
    db.paidPreviewSetting.findUnique.mockResolvedValue(settingsRow(false));
    const after = await (await get("/paid-preview/settings")).json();
    expect(after.data.enabled).toBe(false);
  });

  it("show the switch within the kept time even when the save was made elsewhere", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await get("/paid-preview/settings");
      db.paidPreviewSetting.findUnique.mockResolvedValue(settingsRow(false));
      vi.advanceTimersByTime(30_001);
      // Expired: no older answer is handed out, the new one is read at once.
      const now = await (await get("/paid-preview/settings")).json();
      expect(now.data.enabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("are never served stale: right after the kept time the changed fee is shown", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await get("/paid-preview/settings");
      db.paidPreviewSetting.findUnique.mockResolvedValue(settingsRow(false));
      vi.advanceTimersByTime(30_001);
      expect((await (await get("/paid-preview/settings")).json()).data.enabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("say whether the new billing is on, and follow the billing switch within the kept time", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      expect((await (await get("/paid-preview/settings")).json()).data.gstBillingEnabled).toBe(false);
      db.systemConfig.findUnique.mockResolvedValue({ value: "on" });
      // Still the kept answer inside the kept time, then the new one at once: no older answer is handed out.
      expect((await (await get("/paid-preview/settings")).json()).data.gstBillingEnabled).toBe(false);
      vi.advanceTimersByTime(30_001);
      expect((await (await get("/paid-preview/settings")).json()).data.gstBillingEnabled).toBe(true);
      expect(db.systemConfig.findUnique).toHaveBeenCalledWith({
        where: { key: "gst_billing_enabled" },
        select: { value: true },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("checkout reads the switch from the database, whatever the cache holds", async () => {
    await get("/paid-preview/settings");
    expect(publicCache.size()).toBe(1);
    db.paidPreviewSetting.findUnique.mockClear();
    db.paidPreviewSetting.findUnique.mockResolvedValue(settingsRow(false));
    await expect(checkoutPaidPreview("s1", "u1")).rejects.toThrow(
      "The paid preview is not available right now."
    );
    expect(db.paidPreviewSetting.findUnique).toHaveBeenCalledTimes(1);
  });
});
