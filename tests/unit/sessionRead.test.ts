// GET /sessions/:id over real HTTP with the database and the login lookup faked: what each kind of caller
// sees, and that the independent reads run together.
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
  ...over,
});

const read = () => fetch(`${base}/api/public/sessions/${ID}`);

beforeEach(() => {
  vi.clearAllMocks();
  getSession.mockResolvedValue(null);
  sessionFind.mockResolvedValue(row());
  pagesFind.mockResolvedValue([
    {
      isPreviewPage: true,
      page: { id: "pg1", pageNumber: 1, hasFace: true, artworkUrl: null, artworkWidth: null, artworkHeight: null },
    },
  ]);
  versionsFind.mockResolvedValue([]);
});

describe("reading a session", () => {
  it("answers 404 for an unknown session, and reads no pages", async () => {
    sessionFind.mockResolvedValue(null);
    const res = await read();
    expect(res.status).toBe(404);
    expect(pagesFind).not.toHaveBeenCalled();
    expect(versionsFind).not.toHaveBeenCalled();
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

  it("reads the pages and the versions together", async () => {
    let releasePages!: (v: unknown) => void;
    pagesFind.mockReturnValue(new Promise((r) => (releasePages = r)));
    const pending = read();
    // The versions read started although the pages are still being read.
    await vi.waitFor(() => expect(versionsFind).toHaveBeenCalled());
    releasePages([]);
    expect((await pending).status).toBe(200);
  });
});
