// The cached public lists over real HTTP, with the database faked and Redis broken: reads must not depend
// on Redis at all.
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
  faq: { findMany: vi.fn() },
  theme: { findMany: vi.fn() },
  comic: { findMany: vi.fn(), findFirst: vi.fn() },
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

beforeEach(() => {
  publicCache.clear();
  vi.resetAllMocks();
  db.faq.findMany.mockResolvedValue([{ id: "f1" }]);
  db.theme.findMany.mockResolvedValue([]);
  db.comic.findMany.mockResolvedValue([]);
});

const get = (path: string) => fetch(`${base}/api/public${path}`);

describe("cached public lists", () => {
  it("reads the database once, with Redis down", async () => {
    const first = await get("/faqs?placement=HOME");
    const second = await get("/faqs?placement=HOME");
    expect(first.status).toBe(200);
    expect(await second.json()).toEqual(await first.json());
    expect(second.headers.get("cache-control")).toBe("public, max-age=15");
    expect(db.faq.findMany).toHaveBeenCalledTimes(1);
  });

  it("keeps different query strings apart", async () => {
    await get("/faqs?placement=HOME");
    await get("/faqs?placement=COMIC");
    await get("/comics?gender=BOY");
    await get("/comics?gender=GIRL");
    await get("/comics?gender=BOY");
    expect(db.faq.findMany).toHaveBeenCalledTimes(2);
    expect(db.comic.findMany).toHaveBeenCalledTimes(2);
  });

  it("neither keeps an error nor lets a browser keep it", async () => {
    db.faq.findMany.mockRejectedValueOnce(new Error("database away"));
    const failed = await get("/faqs?placement=HOME");
    expect(failed.status).toBe(500);
    expect(failed.headers.get("cache-control")).toBeNull();
    expect((await get("/faqs?placement=HOME")).status).toBe(200);
  });

  it("sends no browser cache header for themes, which the admin screens read too", async () => {
    expect((await get("/themes")).headers.get("cache-control")).toBeNull();
  });

  it("treats variants of a search term or a book address as one", async () => {
    db.comic.findMany.mockResolvedValue([]);
    await get("/comics?search=Space");
    await get("/comics?search=%20space%20");
    expect(db.comic.findMany).toHaveBeenCalledTimes(1);
    expect(db.comic.findMany.mock.calls[0]?.[0].where.title.contains).toBe(
      "space"
    );

    const id = "abcdef00-0000-4000-8000-0000000000aa";
    db.comic.findFirst.mockResolvedValue({ id, _count: { pages: 1 } });
    expect((await get(`/comics/${id}`)).status).toBe(200);
    expect((await get(`/comics/${id.toUpperCase()}`)).status).toBe(200);
    expect(db.comic.findFirst).toHaveBeenCalledTimes(1);
  });

  it("an admin change empties the cache, an admin read does not", async () => {
    await get("/faqs?placement=HOME");
    await fetch(`${base}/api/admin/anything`);
    await get("/faqs?placement=HOME");
    expect(db.faq.findMany).toHaveBeenCalledTimes(1);

    await fetch(`${base}/api/admin/anything`, { method: "PATCH" });
    await get("/faqs?placement=HOME");
    expect(db.faq.findMany).toHaveBeenCalledTimes(2);
  });
});
