import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";

const db = vi.hoisted(() => ({
  create: vi.fn(),
  count: vi.fn(),
  findMany: vi.fn(),
  deleteMany: vi.fn(),
  userFindMany: vi.fn(),
  groupBy: vi.fn(),
  transaction: vi.fn(),
  queryRaw: vi.fn(),
}));
const settings = vi.hoisted(() => ({ staffLogPurgeEnabled: false }));

vi.mock("../../src/config/env.js", () => ({ config: settings }));
vi.mock("../../src/lib/prisma.js", () => ({
  prisma: {
    staffActionLog: {
      create: db.create,
      count: db.count,
      findMany: db.findMany,
      deleteMany: db.deleteMany,
      groupBy: db.groupBy,
    },
    user: { findMany: db.userFindMany },
    $transaction: db.transaction,
    $queryRaw: db.queryRaw,
  },
}));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { logger } from "../../src/lib/logger.js";
import {
  isLoggedRequest,
  maskEmail,
  pickExtraTargets,
  pickTargets,
  staffActivityLog,
} from "../../src/middlewares/staffActivityLog.js";
import { listStaffActivityLogHandler } from "../../src/controllers/staffActivityLog.controller.js";
import {
  listStaffActivityLog,
  purgeStaffActivityLog,
} from "../../src/services/staffActivityLog.service.js";
import { isSubAdminRoute } from "../../src/config/subAdminRoutes.js";
import { DAY_MS } from "../../src/config/dataDeletion.js";

type FakeReq = Record<string, unknown>;

// Runs the middleware for one request and fires the response "finish" event.
async function run(reqParts: FakeReq, statusCode = 200) {
  const res = Object.assign(new EventEmitter(), { statusCode });
  const next = vi.fn();
  staffActivityLog(
    {
      method: "PATCH",
      headers: { "x-forwarded-for": "203.0.113.9" },
      socket: {},
      params: {},
      route: { path: "/orders/:orderId/sent-to-printer" },
      user: { id: "staff-1", role: "ADMIN" },
      ...reqParts,
    } as never,
    res as never,
    next
  );
  expect(next).toHaveBeenCalledTimes(1);
  res.emit("finish");
  await Promise.resolve();
}

beforeEach(() => {
  Object.values(db).forEach((fn) => fn.mockReset());
  db.create.mockResolvedValue({});
  vi.mocked(logger.warn).mockClear();
  vi.mocked(logger.info).mockClear();
  settings.staffLogPurgeEnabled = false;
});

describe("staffActivityLog middleware", () => {
  it("records who, what, which record, status and address after the response", async () => {
    await run({ params: { orderId: "ord-1" } }, 409);
    expect(db.create).toHaveBeenCalledWith({
      data: {
        userId: "staff-1",
        role: "ADMIN",
        method: "PATCH",
        route: "/orders/:orderId/sent-to-printer",
        targets: { orderId: "ord-1" },
        status: 409,
        ip: "203.0.113.9",
      },
    });
  });

  it("keeps the record id when the router empties req.params on a failing request", async () => {
    const req: Record<string, unknown> = {
      method: "PATCH",
      headers: { "x-forwarded-for": "203.0.113.9" },
      socket: {},
      params: {},
      route: { path: "/orders/:orderId/shipping-address" },
      user: { id: "staff-1", role: "ADMIN" },
    };
    const res = Object.assign(new EventEmitter(), { statusCode: 400 });
    staffActivityLog(req as never, res as never, vi.fn());
    req.params = { orderId: "ord-9" }; // route matched
    req.params = {}; // error path resets it
    res.emit("finish");
    await Promise.resolve();
    expect(db.create.mock.calls[0]![0].data).toMatchObject({
      status: 400,
      targets: { orderId: "ord-9" },
    });
    expect(req.params).toEqual({});
  });

  it("keeps the record id for a request that succeeds", async () => {
    const req: Record<string, unknown> = {
      method: "PATCH",
      params: {},
      route: { path: "/orders/:orderId/sent-to-printer" },
      user: { id: "staff-1", role: "ADMIN" },
    };
    const res = Object.assign(new EventEmitter(), { statusCode: 200 });
    staffActivityLog(req as never, res as never, vi.fn());
    req.params = { orderId: "ord-2" };
    res.emit("finish");
    await Promise.resolve();
    expect(db.create.mock.calls[0]![0].data.targets).toEqual({
      orderId: "ord-2",
    });
  });

  it("writes nothing before the response has finished", () => {
    const res = Object.assign(new EventEmitter(), { statusCode: 200 });
    staffActivityLog(
      {
        method: "POST",
        params: {},
        route: { path: "/x" },
        user: { id: "u" },
      } as never,
      res as never,
      vi.fn()
    );
    expect(db.create).not.toHaveBeenCalled();
  });

  it("never stores the request body, the query string or the address called", async () => {
    await run({
      body: { shippingName: "Asha Rao", shippingPhone: "9999999999" },
      query: { email: "parent@example.com" },
      originalUrl:
        "/api/admin/orders/ord-1/shipping-address?email=parent@example.com",
      params: { orderId: "ord-1" },
    });
    const stored = JSON.stringify(db.create.mock.calls[0]![0]);
    expect(stored).not.toContain("Asha");
    expect(stored).not.toContain("9999999999");
    expect(stored).not.toContain("parent@example.com");
    expect(stored).not.toContain("originalUrl");
    expect(Object.keys(db.create.mock.calls[0]![0].data).sort()).toEqual([
      "ip",
      "method",
      "role",
      "route",
      "status",
      "targets",
      "userId",
    ]);
  });

  it("does not record an ordinary read", async () => {
    await run({ method: "GET", route: { path: "/orders" } });
    await run({ method: "GET", route: { path: "/comics/:id" } });
    expect(db.create).not.toHaveBeenCalled();
  });

  it("records the reads that hand out personal details", async () => {
    await run({
      method: "GET",
      route: { path: "/orders/:orderId/label" },
      params: { orderId: "o" },
    });
    await run({ method: "GET", route: { path: "/customers/export" } });
    expect(db.create).toHaveBeenCalledTimes(2);
  });

  it("does not record a request that matched no route", async () => {
    await run({ route: undefined }, 404);
    expect(db.create).not.toHaveBeenCalled();
  });

  it("a failed insert is only logged: the request is not affected", async () => {
    db.create.mockRejectedValue(new Error("table missing"));
    await run({});
    await new Promise((r) => setImmediate(r));
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.any(String)
    );
  });

  it("a synchronous failure while recording is only logged too", async () => {
    db.create.mockImplementation(() => {
      throw new Error("client broken");
    });
    await expect(run({})).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalled();
  });

  it("stores no parameters as null and caps long values and the number of parameters", () => {
    expect(pickTargets({})).toBeNull();
    expect(pickTargets(undefined)).toBeNull();
    expect(pickTargets({ id: "x".repeat(500) })?.id).toHaveLength(100);
    const many = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [`p${i}`, "v"])
    );
    expect(Object.keys(pickTargets(many) ?? {})).toHaveLength(6);
  });

  it("isLoggedRequest: every changing method, and only the listed reads", () => {
    for (const m of ["POST", "PUT", "PATCH", "DELETE", "patch"]) {
      expect(isLoggedRequest(m, "/anything/:id")).toBe(true);
    }
    expect(isLoggedRequest("GET", "/orders/:orderId/bill-of-supply")).toBe(
      true
    );
    expect(isLoggedRequest("GET", "/users")).toBe(true);
    expect(isLoggedRequest("GET", "/orders/:orderId")).toBe(true);
    expect(isLoggedRequest("HEAD", "/users")).toBe(true);
    expect(isLoggedRequest("HEAD", "/comics")).toBe(false);
    expect(isLoggedRequest("GET", "/comics")).toBe(false);
    expect(isLoggedRequest("GET", "/activity-log")).toBe(false);
  });
});

describe("activity log page", () => {
  const send = () => {
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    return res;
  };

  it("a sub-admin is refused by the guard list and again by the handler", async () => {
    expect(isSubAdminRoute("GET", "/activity-log")).toBe(false);
    const next = vi.fn();
    listStaffActivityLogHandler(
      { user: { role: "SUB_ADMIN" }, query: {} } as never,
      send() as never,
      next
    );
    await new Promise((r) => setImmediate(r));
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 403 })
    );
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it("a Master admin gets a page with names looked up", async () => {
    db.findMany.mockReturnValue("rows");
    db.count.mockReturnValue("count");
    db.transaction.mockResolvedValue([
      [
        {
          id: "l1",
          userId: "staff-1",
          method: "POST",
          route: "/coupons",
          status: 201,
        },
      ],
      1,
      [
        {
          userId: "staff-1",
          role: "ADMIN",
        },
      ],
    ]);
    db.userFindMany.mockResolvedValue([
      { id: "staff-1", name: "Meera", email: "m@unilake.test" },
    ]);
    const res = send();
    listStaffActivityLogHandler(
      {
        user: { role: "ADMIN" },
        query: { userId: "staff-1", from: "2026-12-01", to: "2026-12-02" },
      } as never,
      res as never,
      vi.fn()
    );
    await new Promise((r) => setImmediate(r));
    const where = db.findMany.mock.calls[0]![0].where;
    expect(where.userId).toBe("staff-1");
    expect(where.createdAt.gte.toISOString()).toBe("2026-11-30T18:30:00.000Z");
    expect(where.createdAt.lt.toISOString()).toBe("2026-12-02T18:30:00.000Z");
    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0]![0].data;
    expect(body.entries[0]).toMatchObject({
      userName: "Meera",
      userEmail: "m@unilake.test",
    });
    expect(body.pagination).toEqual({
      page: 1,
      pageSize: 50,
      total: 1,
      totalPages: 1,
    });
  });

  it("rejects dates that do not exist", async () => {
    for (const query of [{ from: "2026-13-45" }, { to: "2026-02-31" }]) {
      const next = vi.fn();
      listStaffActivityLogHandler(
        { user: { role: "ADMIN" }, query } as never,
        send() as never,
        next
      );
      await new Promise((r) => setImmediate(r));
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 400 })
      );
    }
  });

  it("paginates and rejects a bad date", async () => {
    db.transaction.mockResolvedValue([[], 0, []]);
    db.transaction.mockResolvedValue([
      [],
      0,
      [{ userId: "s1", role: "ADMIN" }],
    ]);
    db.userFindMany.mockResolvedValue([
      { id: "s1", name: "A", email: "a@x.in" },
    ]);
    const result = await listStaffActivityLog({ page: 3, pageSize: 20 });
    expect(result.staff).toEqual([
      { id: "s1", name: "A", email: "a@x.in", role: "ADMIN" },
    ]);
    expect(db.userFindMany).toHaveBeenCalledTimes(1);
    expect(db.queryRaw).toHaveBeenCalledTimes(1);
    expect(db.groupBy).not.toHaveBeenCalled();
    expect(db.findMany.mock.calls[0]![0]).toMatchObject({ skip: 40, take: 20 });
    const next = vi.fn();
    listStaffActivityLogHandler(
      { user: { role: "ADMIN" }, query: { from: "yesterday" } } as never,
      send() as never,
      next
    );
    await new Promise((r) => setImmediate(r));
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 400 })
    );
  });
});

describe("review fixes", () => {
  const day = (iso: string) => ({ from: iso, to: iso, page: 1, pageSize: 50 });
  const bounds = async (iso: string) => {
    db.transaction.mockResolvedValue([[], 0, []]);
    await listStaffActivityLog(day(iso));
    return db.findMany.mock.calls.filter((c) => !c[0].distinct).at(-1)![0].where
      .createdAt as {
      gte: Date;
      lt: Date;
    };
  };

  it("a day filter is an Indian day: 17 Dec 18:29:59Z is not 18 Dec, 18:30:00Z is", async () => {
    const { gte, lt } = await bounds("2026-12-18");
    const before = new Date("2026-12-17T18:29:59Z").getTime();
    const start = new Date("2026-12-17T18:30:00Z").getTime();
    const last = new Date("2026-12-18T18:29:59Z").getTime();
    const next = new Date("2026-12-18T18:30:00Z").getTime();
    expect(before >= gte.getTime()).toBe(false);
    expect(start >= gte.getTime() && start < lt.getTime()).toBe(true);
    expect(last < lt.getTime()).toBe(true);
    expect(next < lt.getTime()).toBe(false);
  });

  it("writes on close when the response never finished, once only", async () => {
    const res = Object.assign(new EventEmitter(), { statusCode: 200 });
    staffActivityLog(
      {
        method: "POST",
        params: {},
        route: { path: "/x" },
        user: { id: "u", role: "ADMIN" },
      } as never,
      res as never,
      vi.fn()
    );
    res.emit("close");
    res.emit("finish");
    res.emit("close");
    await Promise.resolve();
    expect(db.create).toHaveBeenCalledTimes(1);
  });

  it("a finished response writes one row although close follows", async () => {
    const res = Object.assign(new EventEmitter(), { statusCode: 200 });
    staffActivityLog(
      {
        method: "POST",
        params: {},
        route: { path: "/x" },
        user: { id: "u", role: "ADMIN" },
      } as never,
      res as never,
      vi.fn()
    );
    res.emit("finish");
    res.emit("close");
    expect(db.create).toHaveBeenCalledTimes(1);
  });

  it("records a HEAD request for a logged read", async () => {
    await run({ method: "HEAD", route: { path: "/customers" } });
    expect(db.create.mock.calls[0]![0].data.method).toBe("HEAD");
  });

  it("bounds the inputs: no huge page, no odd years, no backwards range", async () => {
    const bad = [
      { page: "999999999999" },
      { to: "9999-12-31" },
      { from: "0000-01-01" },
      { from: "2026-12-10", to: "2026-12-09" },
    ];
    for (const query of bad) {
      const next = vi.fn();
      listStaffActivityLogHandler(
        { user: { role: "ADMIN" }, query } as never,
        { status: vi.fn(), json: vi.fn() } as never,
        next
      );
      await new Promise((r) => setImmediate(r));
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 400 })
      );
    }
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it("the staff filter lists staff who are gone or demoted, from the log, with one account lookup", async () => {
    db.transaction.mockResolvedValue([
      [{ id: "l1", userId: "a" }],
      1,
      [
        { userId: "a", role: "ADMIN" },
        { userId: "gone", role: "SUB_ADMIN" },
      ],
    ]);
    db.userFindMany.mockResolvedValue([
      { id: "a", name: "Asha", email: "a@x.in" },
    ]);
    const result = await listStaffActivityLog({ page: 1, pageSize: 50 });
    expect(db.userFindMany).toHaveBeenCalledTimes(1);
    expect(result.staff).toEqual([
      { id: "a", name: "Asha", email: "a@x.in", role: "ADMIN" },
      { id: "gone", name: null, email: null, role: "SUB_ADMIN" },
    ]);
  });

  it("reads the staff list with one DISTINCT ON query, newest row per account, capped, no parameters", async () => {
    db.transaction.mockResolvedValue([[], 0, []]);
    await listStaffActivityLog({ page: 1, pageSize: 50 });
    expect(db.queryRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = db.queryRaw.mock.calls[0]!;
    const sql = (strings as string[]).join("?");
    expect(sql).toContain('DISTINCT ON ("userId")');
    expect(sql).toContain('ORDER BY "userId" ASC, "createdAt" DESC');
    expect(sql).toMatch(/LIMIT/);
    expect(values).toHaveLength(1);
    expect(String((values[0] as { strings: string[] }).strings.join(""))).toBe(
      "200"
    );
  });

  it("masks addresses", () => {
    expect(maskEmail("anurag@gmail.com")).toBe("a***@gmail.com");
    expect(maskEmail("nonsense")).toBe("***");
  });

  it("stores only allowlisted extras, capped, and never a raw address", async () => {
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200,
      locals: {
        staffLogTargets: {
          oldEmailMasked: maskEmail("old@gmail.com"),
          newEmailMasked: maskEmail("new@gmail.com"),
          newRole: "R".repeat(300),
          email: "new@gmail.com",
          body: "x",
        },
      },
    });
    staffActivityLog(
      {
        method: "PATCH",
        params: {},
        route: { path: "/orders/:orderId/notification-email" },
        user: { id: "u", role: "ADMIN" },
      } as never,
      res as never,
      vi.fn()
    );
    res.emit("finish");
    const data = db.create.mock.calls[0]![0].data;
    expect(data.targets).toEqual({
      oldEmailMasked: "o***@gmail.com",
      newEmailMasked: "n***@gmail.com",
      newRole: "R".repeat(100),
    });
    expect(JSON.stringify(data)).not.toContain("new@gmail.com");
    expect(JSON.stringify(data)).not.toContain("old@gmail.com");
  });
});

describe("purgeStaffActivityLog", () => {
  const later = (n: number) => new Date(Date.UTC(2030, 0, 1) + n * 3 * DAY_MS);

  it("report only by default: counts and deletes nothing", async () => {
    db.count.mockResolvedValue(7);
    expect(await purgeStaffActivityLog(later(1))).toBe(0);
    expect(db.deleteMany).not.toHaveBeenCalled();
    expect(db.count.mock.calls[0]![0].where.createdAt.lt).toEqual(
      new Date(later(1).getTime() - 365 * DAY_MS)
    );
  });

  it("deletes old rows in batches when switched on, and checks at most hourly", async () => {
    settings.staffLogPurgeEnabled = true;
    db.findMany.mockResolvedValueOnce([{ id: "a" }, { id: "b" }]);
    db.deleteMany.mockResolvedValue({ count: 2 });
    expect(await purgeStaffActivityLog(later(2))).toBe(2);
    expect(db.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["a", "b"] } },
    });
    expect(
      await purgeStaffActivityLog(new Date(later(2).getTime() + 60_000))
    ).toBe(0);
    expect(db.findMany).toHaveBeenCalledTimes(1);
  });
});

describe("review round 2 fixes", () => {
  const dropped = () => {
    const res = Object.assign(new EventEmitter(), { statusCode: 200 });
    staffActivityLog(
      {
        method: "POST",
        params: {},
        route: { path: "/x" },
        user: { id: "u", role: "ADMIN" },
      } as never,
      res as never,
      vi.fn()
    );
    return res;
  };

  it("stores 499 when the connection closed before the response finished", () => {
    const res = dropped();
    res.emit("close");
    res.emit("finish");
    expect(db.create).toHaveBeenCalledTimes(1);
    expect(db.create.mock.calls[0]![0].data.status).toBe(499);
  });

  it("keeps the real status when the connection closed after the headers were sent", () => {
    const res = dropped();
    res.statusCode = 200;
    Object.assign(res, { headersSent: true });
    res.emit("close");
    expect(db.create).toHaveBeenCalledTimes(1);
    expect(db.create.mock.calls[0]![0].data.status).toBe(200);
  });

  it("stores the real status when the response finished", () => {
    const res = dropped();
    res.statusCode = 201;
    res.emit("finish");
    res.emit("close");
    expect(db.create).toHaveBeenCalledTimes(1);
    expect(db.create.mock.calls[0]![0].data.status).toBe(201);
  });

  it("strips NUL, control characters and lone surrogates from stored values", () => {
    expect(pickTargets({ id: "a\u0000b\u0007c%00" })).toEqual({ id: "abc%00" });
    expect(pickTargets({ id: "x\ud800y" })).toEqual({ id: "xy" });
    expect(pickTargets({ id: "\u0000\u0001" })).toBeNull();
    expect(pickExtraTargets({ newRole: "AD\u0000MIN\udc00" })).toEqual({
      newRole: "ADMIN",
    });
  });

  it("cuts by whole characters, never inside a surrogate pair", () => {
    const value = "\u{1F600}".repeat(150);
    const cut = pickTargets({ id: value })!.id!;
    expect(Array.from(cut)).toHaveLength(100);
    expect(cut).toBe("\u{1F600}".repeat(100));
  });

  it("masks an address that starts with an astral character", () => {
    expect(maskEmail("\u{1F600}x@gmail.com")).toBe("\u{1F600}***@gmail.com");
  });

  it("keeps a placeholder when there was no previous address", () => {
    expect(
      pickExtraTargets({ oldEmailMasked: "", newEmailMasked: "n***@x.in" })
    ).toEqual({ oldEmailMasked: "(none)", newEmailMasked: "n***@x.in" });
    expect(pickExtraTargets({ newEmailMasked: "" })).toBeNull();
  });
});
