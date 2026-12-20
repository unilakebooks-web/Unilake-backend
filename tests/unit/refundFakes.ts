// An in-memory database and a pretend Razorpay for the cancellation and refund tests.
// Transactions run one at a time (standing in for the order row lock) and roll back on error.
import { vi } from "vitest";
import { Prisma } from "../../src/generated/prisma/client.js";

const D = (v: number | string) => new Prisma.Decimal(v);

type Row = Record<string, any>;

export const db = {
  orders: [] as Row[],
  refunds: [] as Row[],
  redemptions: [] as Row[],
  events: [] as Row[],
  extras: [] as Row[],
};

let seq = 0;

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, want]) => {
    const value = row[key];
    if (key === "OR") return (want as Row[]).some((w) => matches(row, w));
    if (key === "AND") return (want as Row[]).every((w) => matches(row, w));
    if (want === null) return value === null || value === undefined;
    if (want instanceof Date) return value?.getTime() === want.getTime();
    if (want instanceof Prisma.Decimal) return value?.eq(want);
    if (typeof want === "object") {
      if ("in" in want) return want.in.includes(value);
      if ("notIn" in want) return !want.notIn.includes(value);
      if ("has" in want) return (value ?? []).includes(want.has);
      if ("lt" in want) return value < want.lt;
      if ("gt" in want) return value > want.gt;
      if ("not" in want) return value !== want.not;
    }
    return value === want;
  });
}

const copy = (row: Row | undefined | null) => (row ? { ...row } : null);
const found = (row: Row | null) => {
  if (!row) throw new Error("not found");
  return row;
};

export function addOrder(data: Row = {}): Row {
  const order = {
    id: "11111111-1111-4111-8111-111111111111",
    orderSessionId: "sess-1",
    status: "PAID",
    amount: D(999),
    refundedAmount: D(0),
    currency: "INR",
    razorpayOrderId: "order_1",
    razorpayPaymentId: "pay_1",
    supersededRazorpayOrderIds: [],
    shiprocketOrderId: null,
    awbNumber: null,
    trackingStatus: null,
    sentToPrinterAt: null,
    cancelRequestedAt: null,
    cancelledAt: null,
    cancelNotifiedAt: null,
    shippedAt: null,
    disputeId: null,
    disputeStatus: null,
    ...data,
  };
  db.orders.push(order);
  return order;
}

// Rows are made one after another in the tests; a clock keeps their order.
let clock = Date.now();
const tick = () => new Date((clock = Math.max(clock + 1, Date.now())));

const withRefunds = (order: Row | null, include?: Row) =>
  order && include?.refunds
    ? { ...order, refunds: db.refunds.filter((r) => r.orderId === order.id) }
    : order;

function committed(orderId: string) {
  return db.refunds
    .filter(
      (r) =>
        r.orderId === orderId &&
        (r.status === "PENDING" || r.status === "PROCESSED")
    )
    .reduce<Prisma.Decimal>((sum, r) => sum.plus(r.amount), D(0));
}

let queue: Promise<unknown> = Promise.resolve();

export const prismaFake = {
  // No preview purchase in these tests.
  paidPreview: { findFirst: vi.fn(async () => null), findUnique: vi.fn(async () => null) },
  paidPreviewRefund: { findUnique: vi.fn(async () => null) },
  order: {
    findUnique: vi.fn(async ({ where, include }: Row) =>
      withRefunds(copy(db.orders.find((o) => matches(o, where))), include)
    ),
    findUniqueOrThrow: vi.fn(async ({ where, include }: Row) =>
      found(
        withRefunds(copy(db.orders.find((o) => matches(o, where))), include)
      )
    ),
    findMany: vi.fn(async ({ where }: Row) =>
      db.orders.filter((o) => matches(o, where)).map((o) => ({ ...o }))
    ),
    findFirst: vi.fn(async ({ where }: Row) =>
      copy(db.orders.find((o) => matches(o, where)))
    ),
    updateMany: vi.fn(async ({ where, data }: Row) => {
      const hit = db.orders.filter((o) => matches(o, where));
      hit.forEach((o) => Object.assign(o, data));
      return { count: hit.length };
    }),
  },
  orderRefund: {
    findMany: vi.fn(async ({ where, take }: Row) =>
      db.refunds
        .filter((r) => matches(r, where))
        .slice(0, take)
        .map((r) => ({ ...r }))
    ),
    findFirst: vi.fn(async ({ where }: Row) =>
      copy(db.refunds.find((r) => matches(r, where)))
    ),
    findUnique: vi.fn(async ({ where }: Row) =>
      copy(db.refunds.find((r) => matches(r, where)))
    ),
    findUniqueOrThrow: vi.fn(async ({ where }: Row) =>
      found(copy(db.refunds.find((r) => matches(r, where))))
    ),
    create: vi.fn(async ({ data }: Row) => {
      for (const key of ["razorpayRefundId", "razorpayDisputeId"]) {
        if (data[key] && db.refunds.some((r) => r[key] === data[key]))
          throw new Error("unique");
      }
      const row = {
        id: `refund-row-${++seq}`,
        status: "REQUESTED",
        razorpayRefundId: null,
        razorpayDisputeId: null,
        notifiedAt: null,
        failureReason: null,
        closedAt: null,
        closedById: null,
        updatedAt: new Date(),
        ...data,
        // The test's own clock, so rows made in the same millisecond keep their order.
        createdAt: tick(),
      };
      db.refunds.push(row);
      return { ...row };
    }),
    update: vi.fn(async ({ where, data }: Row) => {
      const row = db.refunds.find((r) => matches(r, where))!;
      Object.assign(
        row,
        data,
        { updatedAt: new Date() },
        data.createdAt && { createdAt: tick() }
      );
      return { ...row };
    }),
    updateMany: vi.fn(async ({ where, data }: Row) => {
      const hit = db.refunds.filter((r) => matches(r, where));
      hit.forEach((r) => Object.assign(r, data, { updatedAt: new Date() }));
      return { count: hit.length };
    }),
  },
  couponRedemption: {
    updateMany: vi.fn(async ({ where, data }: Row) => {
      const hit = db.redemptions.filter((r) => matches(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    }),
    findUnique: vi.fn(async ({ where }: Row) =>
      copy(db.redemptions.find((r) => r.orderId === where.orderId))
    ),
  },
  pageVersion: { findMany: vi.fn(async () => [{ id: "version-1" }]) },
  webhookEvent: {
    create: vi.fn(async ({ data }: Row) => {
      if (db.events.some((e) => e.eventId === data.eventId)) {
        throw new Prisma.PrismaClientKnownRequestError("duplicate", {
          code: "P2002",
          clientVersion: "test",
        });
      }
      db.events.push({ ...data });
      return data;
    }),
    update: vi.fn(async ({ where, data }: Row) => {
      Object.assign(
        db.events.find((e) => e.eventId === where.eventId) ?? {},
        data
      );
    }),
    delete: vi.fn(async ({ where }: Row) => {
      db.events = db.events.filter((e) => e.eventId !== where.eventId);
    }),
  },
  extraPaymentRefund: {
    create: vi.fn(async ({ data }: Row) => {
      if (db.extras.some((r) => r.razorpayPaymentId === data.razorpayPaymentId))
        throw new Prisma.PrismaClientKnownRequestError("duplicate", {
          code: "P2002",
          clientVersion: "test",
        });
      const row = {
        id: `extra-row-${++seq}`,
        status: "REQUESTED",
        razorpayRefundId: null,
        failureReason: null,
        notifiedAt: null,
        delayedNotifiedAt: null,
        createdAt: tick(),
        updatedAt: new Date(),
        ...data,
      };
      db.extras.push(row);
      return { ...row };
    }),
    findMany: vi.fn(async ({ where, take }: Row) =>
      db.extras
        .filter((r) => matches(r, where))
        .slice(0, take)
        .map((r) => ({ ...r }))
    ),
    findUnique: vi.fn(async ({ where }: Row) =>
      copy(db.extras.find((r) => matches(r, where)))
    ),
    findFirst: vi.fn(async ({ where }: Row) =>
      copy(db.extras.find((r) => matches(r, where)))
    ),
    findUniqueOrThrow: vi.fn(async ({ where }: Row) =>
      found(copy(db.extras.find((r) => matches(r, where))))
    ),
    updateMany: vi.fn(async ({ where, data }: Row) => {
      const hit = db.extras.filter((r) => matches(r, where));
      const set = Object.fromEntries(
        Object.entries(data).filter(([, value]) => value !== undefined)
      );
      hit.forEach((r) => Object.assign(r, set, { updatedAt: new Date() }));
      return { count: hit.length };
    }),
  },
  $queryRaw: vi.fn(async () => []),
  // The two raw statements: the refunded total, and the dispute columns.
  $executeRaw: vi.fn(
    async (strings: TemplateStringsArray, ...values: any[]) => {
      const sql = strings.join("?");
      if (sql.includes(`"refundedAmount"`)) {
        const order = db.orders.find((o) => o.id === values[1])!;
        order.refundedAmount = Prisma.Decimal.min(
          order.amount as Prisma.Decimal,
          committed(order.id)
        );
      } else if (sql.includes(`"disputeId"`)) {
        const order = db.orders.find((o) => o.id === values[2])!;
        order.disputeId = values[0];
        order.disputeStatus = values[1];
      }
      return 1;
    }
  ),
  $transaction: vi.fn((work: (tx: unknown) => Promise<unknown>) => {
    const run = queue.then(async () => {
      const before = [db.orders, db.refunds, db.redemptions].map((t) =>
        t.map((r) => ({ ...r }))
      );
      try {
        return await work(prismaFake);
      } catch (error) {
        [db.orders, db.refunds, db.redemptions].forEach((t, i) => {
          t.forEach((r, j) => before[i]![j] && Object.assign(r, before[i]![j]));
          t.splice(before[i]!.length);
        });
        throw error;
      }
    });
    queue = run.catch(() => undefined);
    return run;
  }),
};

/** The pretend Razorpay. `next` decides how the coming refund calls answer. */
export const razorpayFake = {
  refunds: [] as Row[],
  posts: [] as { url: string; headers: Row; body: Row }[],
  keys: new Map<string, string>(),
  next: [] as (
    | "ok"
    | "pending"
    | "timeout"
    | "lost"
    | "500"
    | "409"
    | "400"
    | "inProgress"
  )[],
  listDown: false,
};

const reply = (status: number, body: unknown) => ({
  ok: status < 300,
  status,
  json: async () => body,
});

export const fetchFake = vi.fn(async (url: string, init: Row = {}) => {
  if (!url.startsWith("https://api.razorpay.com/v1/payments/"))
    throw new Error(`unexpected ${url}`);
  const paymentId = url.split("/payments/")[1]!.split("/")[0]!;
  if (init.method !== "POST") {
    if (razorpayFake.listDown) return reply(503, {});
    return reply(200, {
      items: razorpayFake.refunds.filter((r) => r.payment_id === paymentId),
    });
  }
  const body = JSON.parse(init.body);
  razorpayFake.posts.push({ url, headers: init.headers, body });
  // A key seen before with another body is refused (the worst case: also after a failure).
  const key = init.headers["X-Refund-Idempotency"];
  const seen = razorpayFake.keys.get(key);
  if (seen !== undefined && seen !== init.body)
    return reply(400, {
      error: { description: "Different request with the same idempotency key has already been processed" },
    });
  razorpayFake.keys.set(key, init.body);
  // As Razorpay does with the idempotency key: a repeat answers with the refund already made.
  const repeat = razorpayFake.refunds.find((r) => r.receipt === body.receipt);
  if (repeat) return reply(200, repeat);
  const mode = razorpayFake.next.shift() ?? "ok";
  const error = (status: number, description: string) =>
    reply(status, { error: { description } });
  if (mode === "timeout")
    throw new Error("The operation was aborted due to timeout");
  if (mode === "500") return error(500, "server error");
  if (mode === "409") return error(409, "still processing");
  if (mode === "400")
    return error(400, "Your account does not have enough balance");
  if (mode === "inProgress")
    return error(400, "Another payment operation in progress");
  const refund = {
    id: `rfnd_${razorpayFake.refunds.length + 1}`,
    payment_id: paymentId,
    amount: body.amount,
    receipt: body.receipt,
    status: mode === "pending" ? "pending" : "processed",
  };
  razorpayFake.refunds.push(refund);
  // "lost": Razorpay made the refund but the answer never arrived.
  if (mode === "lost") throw new Error("socket hang up");
  return reply(200, refund);
});

export function resetFakes() {
  db.orders = [];
  db.refunds = [];
  db.redemptions = [];
  db.events = [];
  db.extras = [];
  razorpayFake.refunds = [];
  razorpayFake.posts = [];
  razorpayFake.keys.clear();
  razorpayFake.next = [];
  razorpayFake.listDown = false;
}
