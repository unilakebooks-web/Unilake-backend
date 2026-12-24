// GET /sessions/:id over real HTTP with the database and the login lookup faked: what each kind of caller
// sees, and that the session, its pages and its versions are read in one query.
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

// Any model method not set up answers as an empty database would.
const db = vi.hoisted(() => {
  const fns = new Map<string, any>();
  const model = (name: string) =>
    new Proxy(
      {},
      {
        get(_t, method: string) {
          const key = `${name}.${method}`;
          if (!fns.has(key)) {
            fns.set(
              key,
              vi.fn(async () =>
                method === "findMany" ? [] : method === "count" ? 0 : null
              )
            );
          }
          return fns.get(key);
        },
      }
    );
  return new Proxy({}, { get: (_t, name: string) => model(name) }) as any;
});

vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/redis.js", () => {
  const down = new Proxy({}, { get() { throw new Error("Redis is down"); } });
  return { redis: down, redisConnection: down, connection: down, default: down };
});
vi.mock("../../src/jobs/queues.js", () => ({
  sdGenerationQueue: { addBulk: vi.fn(), getJob: vi.fn() },
  shiprocketQueue: { add: vi.fn() },
  pdfCompilationQueue: { add: vi.fn() },
}));
vi.mock("../../src/lib/auth.js", () => ({
  auth: { api: { getSession: vi.fn() } },
}));

import { auth } from "../../src/lib/auth.js";
import router from "../../src/routes/public.js";
import { errorHandler } from "../../src/middlewares/errorHandler.js";

const getSession = auth.api.getSession as unknown as ReturnType<typeof vi.fn>;
const sessionFind = db.orderSession.findUnique as ReturnType<typeof vi.fn>;
const pagesFind = db.sessionPage.findMany as ReturnType<typeof vi.fn>;
const versionsFind = db.pageVersion.findMany as ReturnType<typeof vi.fn>;

let server: http.Server;
let base = "";

beforeAll(async () => {
  const app = express();
  app.use("/api/public", router);
  app.use(errorHandler);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

const ID = "11111111-1111-4111-8111-111111111111";
const row = (over: Record<string, unknown> = {}) => ({
  id: ID,
  comicId: "c1",
  userId: "owner",
  childName: "Asha",
  pronounKey: "she",
  age: 5,
  birthMonth: 3,
  notificationEmail: "a@example.com",
  coverType: "SOFTCOVER",
  status: "PREVIEW_READY",
  bestPhotoUrl: "https://x/p.jpg",
  shippingName: "Name",
  shippingLine1: "Line",
  shippingLine2: null,
  shippingCity: "City",
  shippingState: "State",
  shippingZip: "400001",
  shippingCountry: "IN",
  shippingPhone: "9999999999",
  wsRoomToken: "tok",
  createdAt: new Date(),
  updatedAt: new Date(),
  expiresAt: new Date(Date.now() + 3600_000),
  isSample: false,
  filesDeletedAt: null,
  photoDeletedAt: null,
  comic: { id: "c1", title: "Book", freePreviewPages: 2, coverThumbnailUrls: [] },
  paidPreview: null,
  order: null,
  sessionPages: [
    {
      isPreviewPage: true,
      page: { id: "pg1", pageNumber: 1, hasFace: true, artworkUrl: null, artworkWidth: null, artworkHeight: null },
    },
  ],
  pageVersions: [],
  ...over,
});

const read = () => fetch(`${base}/api/public/sessions/${ID}`);

beforeEach(() => {
  vi.clearAllMocks();
  getSession.mockResolvedValue(null);
  sessionFind.mockResolvedValue(row());
});

describe("reading a session", () => {
  it("answers 404 for an unknown session", async () => {
    sessionFind.mockResolvedValue(null);
    const res = await read();
    expect(res.status).toBe(404);
  });

  it("answers 404 for an unknown session even when the login lookup breaks", async () => {
    sessionFind.mockResolvedValue(null);
    getSession.mockRejectedValue(new Error("auth down"));
    expect((await read()).status).toBe(404);
  });

  it("shows an expired session as expired", async () => {
    sessionFind.mockResolvedValue(row({ expiresAt: new Date(Date.now() - 1000) }));
    const res = await read();
    expect(res.status).toBe(200);
    expect((await res.json()).data.isExpired).toBe(true);
  });

  it("hides the details from a visitor who is not signed in, as a share link holder is", async () => {
    const res = await read();
    const body = (await res.json()).data;
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(body.detailsHidden).toBe(true);
    expect(body.notificationEmail).toBeNull();
    expect(body.shippingLine1).toBeNull();
    expect(body.pages).toHaveLength(1);
  });

  it("hides the details from another signed-in account", async () => {
    getSession.mockResolvedValue({ user: { id: "someone-else", role: "USER" } });
    const body = (await (await read()).json()).data;
    expect(body.detailsHidden).toBe(true);
    expect(body.notificationEmail).toBeNull();
    expect(body.shippingLine1).toBeNull();
  });

  it("shows the details to the owner", async () => {
    getSession.mockResolvedValue({ user: { id: "owner", role: "USER" } });
    const body = (await (await read()).json()).data;
    expect(body.detailsHidden).toBeUndefined();
    expect(body.notificationEmail).toBe("a@example.com");
  });

  it("shows the details to staff", async () => {
    getSession.mockResolvedValue({ user: { id: "staff", role: "ADMIN" } });
    const body = (await (await read()).json()).data;
    expect(body.notificationEmail).toBe("a@example.com");
  });

  it("treats a broken login lookup as a visitor who is not signed in", async () => {
    getSession.mockRejectedValue(new Error("auth down"));
    const res = await read();
    expect(res.status).toBe(200);
    expect((await res.json()).data.detailsHidden).toBe(true);
  });

  it("looks up the viewer while the session is still being read", async () => {
    let releaseSession!: (v: unknown) => void;
    sessionFind.mockReturnValue(new Promise((r) => (releaseSession = r)));
    const pending = read();
    await vi.waitFor(() => expect(getSession).toHaveBeenCalled());
    releaseSession(row());
    expect((await pending).status).toBe(200);
  });

  it("reads the pages and the versions in the same query as the session", async () => {
    const res = await read();
    expect(res.status).toBe(200);
    expect(sessionFind).toHaveBeenCalledTimes(1);
    const args = sessionFind.mock.calls[0]![0];
    expect(args.relationLoadStrategy).toBe("join");
    expect(args.include.sessionPages).toBeDefined();
    expect(args.include.pageVersions).toBeDefined();
    expect(pagesFind).not.toHaveBeenCalled();
    expect(versionsFind).not.toHaveBeenCalled();
  });
});

describe("a book whose photo was changed after payment", () => {
  const version = (id: string, variantIndex: number, photoVersion: number) => ({
    id,
    pageId: "pg1",
    variantIndex,
    status: "SD_READY",
    finalImageUrl: null,
    displayImageUrl: null,
    retryCount: 0,
    isSelected: false,
    errorMessage: null,
    photoVersion,
  });

  it("shows only the pages of the current photo, and tells how many were hidden and how many extra tries there are", async () => {
    sessionFind.mockResolvedValue(
      row({
        status: "PAID_PAGES_READY",
        photoChangesUsed: 1,
        pageVersions: [version("old-0", 0, 0), version("old-1", 1, 0), version("new-2", 2, 1)],
      })
    );
    const data = (await (await read()).json()).data;
    expect(data.photoChanges).toEqual({ used: 1, max: 3, extraTries: 2 });
    expect(data.pages[0].variants.map((v: { pageVersionId: string }) => v.pageVersionId)).toEqual(["new-2"]);
    expect(data.pages[0].earlierPhotoVariants).toBe(2);
  });

  it("is plain for a book whose photo was never changed", async () => {
    sessionFind.mockResolvedValue(
      row({ photoChangesUsed: 0, pageVersions: [version("a", 0, 0)] })
    );
    const data = (await (await read()).json()).data;
    expect(data.photoChanges).toEqual({ used: 0, max: 3, extraTries: 0 });
    expect(data.pages[0].earlierPhotoVariants).toBe(0);
    expect(data.pages[0].variants).toHaveLength(1);
  });
});
