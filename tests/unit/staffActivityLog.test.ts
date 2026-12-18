import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";

const db = vi.hoisted(() => ({
  create: vi.fn(),
  count: vi.fn(),
  findMany: vi.fn(),
  deleteMany: vi.fn(),
  userFindMany: vi.fn(),
  transaction: vi.fn(),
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
    },
    user: { findMany: db.userFindMany },
    $transaction: db.transaction,
  },
}));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { logger } from "../../src/lib/logger.js";
import {
  isLoggedRequest,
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
      ip: "203.0.113.9",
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
      ip: "203.0.113.9",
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
    await run({ method: "GET", route: { path: "/orders/:orderId" } });
    await run({ method: "GET", route: { path: "/orders" } });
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
    expect(where.createdAt.gte.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(where.createdAt.lt.toISOString()).toBe("2026-12-03T00:00:00.000Z");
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
    db.transaction.mockResolvedValue([[], 0]);
    db.userFindMany.mockResolvedValue([{ id: "s1", name: "A", email: "a@x.in" }]);
    const result = await listStaffActivityLog({ page: 3, pageSize: 20 });
    expect(result.staff).toEqual([{ id: "s1", name: "A", email: "a@x.in" }]);
    expect(db.userFindMany.mock.calls[0]![0].where).toEqual({
      role: { in: ["ADMIN", "SUB_ADMIN"] },
    });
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
