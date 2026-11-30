// Bulk coupon batches: the batch id set at creation, the one-time backfill of
// batches created before it existed, the admin list with each batch folded into one
// row, reading a batch, and switching a whole batch on or off. Runs against the Neon
// TEST branch only (the setup import refuses any other database).
import "../setup/env.js";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "../../src/lib/prisma.js";
import {
  createBulkCoupons,
  createCoupon,
  getCouponBatch,
  listCoupons,
  listCouponsGrouped,
  setCouponBatchStatus,
} from "../../src/services/coupon.service.js";
import {
  createBulkCouponsSchema,
  createCouponSchema,
  listCouponsQuerySchema,
} from "../../src/validators/coupon.schema.js";
import { NotFoundError } from "../../src/utils/errors.js";

// Everything these tests create carries this marker, so cleanup is exact.
const MARK = "__vitest_batch__";
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const ADMIN = "vitest-admin";
const NAME = (label: string) => `${MARK} ${RUN} ${label}`;

let userId: string;
let comicId: string;

const bulk = (label: string, overrides: Record<string, unknown> = {}) =>
  createBulkCoupons(
    createBulkCouponsSchema.parse({
      name: NAME(label),
      discountType: "PERCENT",
      percentOff: 10,
      quantity: 3,
      ...overrides,
    }),
    ADMIN
  );

const single = (label: string, overrides: Record<string, unknown> = {}) =>
  createCoupon(
    createCouponSchema.parse({
      name: NAME(label),
      discountType: "PERCENT",
      percentOff: 10,
      code: `BT-${RUN}-${label}`.toUpperCase().replace(/[^A-Z0-9-]/g, ""),
      ...overrides,
    }),
    ADMIN
  );

// The admin list, scoped to this run by the search (the test database is shared).
const grouped = (overrides: Record<string, unknown> = {}) =>
  listCouponsGrouped(
    listCouponsQuerySchema.parse({
      search: `${MARK} ${RUN}`,
      groupBatches: "true",
      ...overrides,
    })
  );

async function redeem(couponId: string) {
  const session = await prisma.orderSession.create({
    data: { comicId, userId, expiresAt: new Date(Date.now() + 86_400_000) },
  });
  const order = await prisma.order.create({
    data: {
      orderSessionId: session.id,
      amount: 100,
      currency: "INR",
      countryCode: "IN",
      coverType: "HARDCOVER",
    },
  });
  await prisma.couponRedemption.create({
    data: {
      couponId,
      orderId: order.id,
      userId,
      status: "REDEEMED",
      discountAmount: 10,
    },
  });
}

async function cleanup() {
  const coupons = await prisma.coupon.findMany({
    where: { name: { startsWith: MARK } },
    select: { id: true },
  });
  const users = await prisma.user.findMany({
    where: { email: { startsWith: `${MARK}-` } },
    select: { id: true },
  });
  const couponIds = coupons.map((c) => c.id);
  const userIds = users.map((u) => u.id);
  const sessions = await prisma.orderSession.findMany({
    where: { userId: { in: userIds } },
    select: { id: true },
  });
  const sessionIds = sessions.map((s) => s.id);
  await prisma.couponRedemption.deleteMany({
    where: {
      OR: [{ couponId: { in: couponIds } }, { userId: { in: userIds } }],
    },
  });
  await prisma.order.deleteMany({
    where: { orderSessionId: { in: sessionIds } },
  });
  await prisma.orderSession.deleteMany({ where: { id: { in: sessionIds } } });
  await prisma.coupon.deleteMany({ where: { id: { in: couponIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
}

beforeAll(async () => {
  await cleanup();
  const user = await prisma.user.create({
    data: {
      id: `${MARK}-${RUN}`,
      name: "Vitest Batch",
      email: `${MARK}-${RUN}@example.test`,
    },
  });
  userId = user.id;
  const comic = await prisma.comic.findFirst({ select: { id: true } });
  if (!comic)
    throw new Error("The test database needs a comic (run the seed script).");
  comicId = comic.id;
});

afterAll(async () => {
  await cleanup();
  await prisma.$disconnect();
});

describe("bulk creation", () => {
  it("gives every code of a batch the same batch id and the same creation time", async () => {
    const coupons = await bulk("same-id", { quantity: 4 });
    const rows = await prisma.coupon.findMany({
      where: { id: { in: coupons.map((c) => c.id) } },
      select: { batchId: true, createdAt: true },
    });
    expect(new Set(rows.map((r) => r.batchId)).size).toBe(1);
    expect(rows[0]!.batchId).toMatch(/^[0-9a-f-]{36}$/);
    // The backfill of older batches relies on this.
    expect(new Set(rows.map((r) => r.createdAt.getTime())).size).toBe(1);
  });

  it("two batches get different ids, and a single coupon gets none", async () => {
    const a = await bulk("two-a", { quantity: 2 });
    const b = await bulk("two-b", { quantity: 2 });
    const s = await single("lonely");
    const rows = await prisma.coupon.findMany({
      where: { id: { in: [a[0]!.id, b[0]!.id, s.id] } },
      select: { id: true, batchId: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r.batchId]));
    expect(byId.get(a[0]!.id)).not.toBe(byId.get(b[0]!.id));
    expect(byId.get(s.id)).toBeNull();
  });
});

describe("backfill of batches made before the batch id", () => {
  it("groups single-use codes sharing name, creation time and creator; leaves others alone", async () => {
    const dir = readdirSync("prisma/migrations").find((d) =>
      d.endsWith("_coupon_batch_id")
    )!;
    const sql = readFileSync(
      join("prisma/migrations", dir, "migration.sql"),
      "utf8"
    );
    const backfill = sql.slice(sql.indexOf("WITH g"));

    const at = new Date("2026-11-20T10:00:00.000Z");
    const common = {
      discountType: "PERCENT" as const,
      percentOff: 5,
      createdById: ADMIN,
      updatedById: ADMIN,
      createdAt: at,
    };
    await prisma.coupon.createMany({
      data: [
        {
          ...common,
          code: `BF-${RUN}-1`,
          name: NAME("old batch"),
          kind: "SINGLE_USE",
          usageLimit: 1,
        },
        {
          ...common,
          code: `BF-${RUN}-2`,
          name: NAME("old batch"),
          kind: "SINGLE_USE",
          usageLimit: 1,
        },
        // A third code of the same old batch: one id for all three.
        {
          ...common,
          code: `BF-${RUN}-8`,
          name: NAME("old batch"),
          kind: "SINGLE_USE",
          usageLimit: 1,
        },
        // Same name and time but made by two different admins: not a batch.
        {
          ...common,
          code: `BF-${RUN}-6`,
          name: NAME("two admins"),
          kind: "SINGLE_USE",
          usageLimit: 1,
        },
        {
          ...common,
          createdById: "vitest-other-admin",
          code: `BF-${RUN}-7`,
          name: NAME("two admins"),
          kind: "SINGLE_USE",
          usageLimit: 1,
        },
        // Same time, one code only: a coupon made on its own.
        {
          ...common,
          code: `BF-${RUN}-3`,
          name: NAME("old single"),
          kind: "SINGLE_USE",
          usageLimit: 1,
        },
        // Public coupons are never batched.
        {
          ...common,
          code: `BF-${RUN}-4`,
          name: NAME("old public"),
          kind: "PUBLIC",
        },
        {
          ...common,
          code: `BF-${RUN}-5`,
          name: NAME("old public"),
          kind: "PUBLIC",
        },
      ],
    });

    // Run inside a transaction that is rolled back, so the shared test database
    // is not changed beyond this run's rows.
    const seen = await prisma
      .$transaction(async (tx) => {
        await tx.$executeRawUnsafe(backfill);
        const rows = await tx.coupon.findMany({
          where: { code: { startsWith: `BF-${RUN}-` } },
          select: { code: true, batchId: true },
          orderBy: { code: "asc" },
        });
        throw Object.assign(new Error("rollback"), { rows });
      })
      .catch((e: { rows?: { code: string; batchId: string | null }[] }) => {
        // Only the planned rollback carries rows; a failing backfill surfaces its own error.
        if (!e?.rows) throw e;
        return e.rows;
      });

    const id = (n: number) =>
      seen.find((r) => r.code === `BF-${RUN}-${n}`)!.batchId;
    expect(id(1)).not.toBeNull();
    expect(id(2)).toBe(id(1));
    expect(id(8)).toBe(id(1));
    expect(id(3)).toBeNull();
    expect(id(4)).toBeNull();
    expect(id(5)).toBeNull();
    expect(id(6)).toBeNull();
    expect(id(7)).toBeNull();
    await prisma.coupon.deleteMany({
      where: { code: { startsWith: `BF-${RUN}-` } },
    });
  });
});

describe("grouped admin list", () => {
  let liveBatch: string;
  let offBatch: string;

  beforeAll(async () => {
    await prisma.coupon.deleteMany({
      where: { name: { startsWith: `${MARK} ${RUN}` } },
    });
    const off = await bulk("list off", { quantity: 2, isActive: false });
    offBatch = (
      await prisma.coupon.findUniqueOrThrow({ where: { id: off[0]!.id } })
    ).batchId!;
    await single("list single");
    const live = await bulk("list live", { quantity: 3 });
    liveBatch = (
      await prisma.coupon.findUniqueOrThrow({ where: { id: live[0]!.id } })
    ).batchId!;
  });

  it("shows each batch as one row with its totals, live rows first, newest first", async () => {
    const { items, pagination } = await grouped();
    expect(pagination.total).toBe(3);
    expect(items.map((i) => i.type)).toEqual(["batch", "coupon", "batch"]);
    const first = items[0] as Extract<
      (typeof items)[number],
      { type: "batch" }
    >;
    expect(first.batch).toMatchObject({
      id: liveBatch,
      name: NAME("list live"),
      kind: "SINGLE_USE",
      codeCount: 3,
      activeCount: 3,
      usedUpCount: 0,
      redeemed: 0,
    });
    expect(first.batch.sample.percentOff?.toString()).toBe("10");
    const last = items[2] as Extract<(typeof items)[number], { type: "batch" }>;
    expect(last.batch).toMatchObject({
      id: offBatch,
      activeCount: 0,
      codeCount: 2,
    });
  });

  it("pages by row, not by code", async () => {
    const page1 = await grouped({ pageSize: "2", page: "1" });
    const page2 = await grouped({ pageSize: "2", page: "2" });
    expect(page1.items).toHaveLength(2);
    expect(page2.items).toHaveLength(1);
    expect(page1.pagination).toMatchObject({ total: 3, totalPages: 2 });
  });

  it("finds a batch by one of its codes, with the totals of the whole batch", async () => {
    const { coupons } = await getCouponBatch(liveBatch);
    const { items } = await listCouponsGrouped(
      listCouponsQuerySchema.parse({
        search: coupons[1]!.code,
        groupBatches: "true",
      })
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      type: "batch",
      batch: { id: liveBatch, codeCount: 3 },
    });
  });

  it("the status filter matches codes: an off batch is found by 'inactive' only", async () => {
    const inactive = await grouped({ status: "inactive" });
    expect(
      inactive.items.map((i) => (i.type === "batch" ? i.batch.id : "single"))
    ).toEqual([offBatch]);
    const active = await grouped({ status: "active" });
    expect(active.items.map((i) => i.type)).toEqual(["batch", "coupon"]);
  });

  it("filters by kind, and shows a batch of one code as a plain coupon", async () => {
    const one = await bulk("list one", { quantity: 1 });
    const singleUse = await grouped({ kind: "SINGLE_USE" });
    // The one-code batch is a coupon row; the two batches stay batches.
    expect(singleUse.items.map((i) => i.type).sort()).toEqual([
      "batch",
      "batch",
      "coupon",
    ]);
    expect(
      singleUse.items.some(
        (i) => i.type === "coupon" && i.coupon.id === one[0]!.id
      )
    ).toBe(true);
    const pub = await grouped({ kind: "PUBLIC" });
    expect(pub.items.map((i) => i.type)).toEqual(["coupon"]);
    await prisma.coupon.delete({ where: { id: one[0]!.id } });
  });

  it("treats % _ and \\ in the search literally", async () => {
    // Each pair differs only where a wildcard would match: an unescaped % would match
    // "100X off", _ would match "aXb", and \ would vanish and match "cd".
    const made = {
      pct: await single("esc 100% off", { code: `ESC-${RUN}-P1` }),
      pctX: await single("esc 100X off", { code: `ESC-${RUN}-P2` }),
      und: await single("esc a_b", { code: `ESC-${RUN}-U1` }),
      undX: await single("esc aXb", { code: `ESC-${RUN}-U2` }),
      bsl: await single("esc c\\d", { code: `ESC-${RUN}-B1` }),
      bslX: await single("esc cd", { code: `ESC-${RUN}-B2` }),
    };
    const ids = async (term: string) =>
      (await grouped({ search: `${MARK} ${RUN} esc ${term}` })).items.map(
        (i) => (i.type === "coupon" ? i.coupon.id : i.batch.id)
      );
    expect(await ids("100% off")).toEqual([made.pct.id]);
    expect(await ids("a_b")).toEqual([made.und.id]);
    expect(await ids("c\\d")).toEqual([made.bsl.id]);
    await prisma.coupon.deleteMany({
      where: { id: { in: Object.values(made).map((c) => c.id) } },
    });
  });

  it("counts expired codes over the whole batch, not from the first code", async () => {
    const made = await bulk("count expired", { quantity: 3 });
    const batchId = (
      await prisma.coupon.findUniqueOrThrow({ where: { id: made[0]!.id } })
    ).batchId!;
    const first = [...made].sort((a, b) => a.code.localeCompare(b.code))[0]!;
    await prisma.coupon.update({
      where: { id: first.id },
      data: { endsAt: new Date(Date.now() - 60_000) },
    });
    const { batch } = await getCouponBatch(batchId);
    expect(batch).toMatchObject({
      codeCount: 3,
      expiredCount: 1,
      usedUpCount: 0,
    });
    await prisma.coupon.deleteMany({ where: { batchId } });
  });

  it("a partly-on batch is found by both status filters, with whole-batch totals", async () => {
    const made = await bulk("partly on", { quantity: 3 });
    const batchId = (
      await prisma.coupon.findUniqueOrThrow({ where: { id: made[0]!.id } })
    ).batchId!;
    await prisma.coupon.update({
      where: { id: made[0]!.id },
      data: { isActive: false },
    });
    const pick = (items: Awaited<ReturnType<typeof grouped>>["items"]) =>
      items.find((i) => i.type === "batch" && i.batch.id === batchId);
    for (const status of ["active", "inactive"]) {
      const found = pick((await grouped({ status })).items);
      expect(found).toMatchObject({
        type: "batch",
        batch: { codeCount: 3, activeCount: 2 },
      });
    }
    await prisma.coupon.deleteMany({ where: { batchId } });
  });

  it("the flat list without groupBatches is unchanged: one row per code", async () => {
    const flat = await listCoupons(
      listCouponsQuerySchema.parse({ search: `${MARK} ${RUN} list` })
    );
    expect(flat.pagination.total).toBe(6);
    expect(flat).not.toHaveProperty("items");
  });
});

describe("reading and switching a batch", () => {
  it("returns every code, by code, and 404 for an unknown batch", async () => {
    const made = await bulk("read", { quantity: 3 });
    const batchId = (
      await prisma.coupon.findUniqueOrThrow({ where: { id: made[0]!.id } })
    ).batchId!;
    const { batch, coupons } = await getCouponBatch(batchId);
    expect(batch.codeCount).toBe(3);
    expect(coupons.map((c) => c.code)).toEqual(
      [...made.map((c) => c.code)].sort()
    );
    await expect(
      getCouponBatch("00000000-0000-4000-8000-000000000000")
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("switches every code off, then back on except the used-up one", async () => {
    const made = await bulk("switch", { quantity: 3 });
    const batchId = (
      await prisma.coupon.findUniqueOrThrow({ where: { id: made[0]!.id } })
    ).batchId!;
    const other = await single("switch neighbour");

    const before = await prisma.coupon.findUniqueOrThrow({
      where: { id: made[1]!.id },
    });
    const off = await setCouponBatchStatus(batchId, ADMIN, false);
    // Checkout compares updatedAt to notice an admin change made while it was pricing.
    const after = await prisma.coupon.findUniqueOrThrow({
      where: { id: made[1]!.id },
    });
    expect(after.updatedAt.getTime()).toBeGreaterThan(
      before.updatedAt.getTime()
    );
    expect(off).toEqual({ changed: 3, skippedUsedUp: 0, skippedExpired: 0 });
    expect((await getCouponBatch(batchId)).batch.activeCount).toBe(0);
    // Switching off again changes nothing.
    expect((await setCouponBatchStatus(batchId, ADMIN, false)).changed).toBe(0);

    await redeem(made[0]!.id);
    const on = await setCouponBatchStatus(batchId, ADMIN, true);
    expect(on).toEqual({ changed: 2, skippedUsedUp: 1, skippedExpired: 0 });
    expect((await getCouponBatch(batchId)).batch).toMatchObject({
      activeCount: 2,
      usedUpCount: 1,
      redeemed: 1,
    });
    const usedUp = await prisma.coupon.findUniqueOrThrow({
      where: { id: made[0]!.id },
    });
    expect(usedUp.isActive).toBe(false);
    expect(usedUp.updatedById).toBe(ADMIN);

    // A coupon outside the batch is never touched.
    expect(
      (await prisma.coupon.findUniqueOrThrow({ where: { id: other.id } }))
        .isActive
    ).toBe(true);
  });

  it("leaves expired codes off when switching on, and says so", async () => {
    const made = await bulk("expired", { quantity: 3 });
    const batchId = (
      await prisma.coupon.findUniqueOrThrow({ where: { id: made[0]!.id } })
    ).batchId!;
    await setCouponBatchStatus(batchId, ADMIN, false);
    // One code's end date has passed (as if edited on its own).
    await prisma.coupon.update({
      where: { id: made[1]!.id },
      data: { endsAt: new Date(Date.now() - 60_000) },
    });
    const on = await setCouponBatchStatus(batchId, ADMIN, true);
    expect(on).toMatchObject({
      changed: 2,
      skippedUsedUp: 0,
      skippedExpired: 1,
    });
    expect(
      (await prisma.coupon.findUniqueOrThrow({ where: { id: made[1]!.id } }))
        .isActive
    ).toBe(false);
  });

  it("refuses an unknown batch", async () => {
    await expect(
      setCouponBatchStatus("00000000-0000-4000-8000-000000000000", ADMIN, false)
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});
