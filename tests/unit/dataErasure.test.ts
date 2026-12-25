import { describe, it, expect, vi, beforeEach } from "vitest";

// Erasure of one person, against a fake database that records every write. No server is needed.

const world = vi.hoisted(() => ({
  writes: [] as { op: string; args: any }[],
  events: [] as string[],
  request: null as any,
  claimCount: 1,
  role: "USER",
  sessionIds: [
    "11111111-1111-4111-8111-111111111111",
    "22222222-2222-4222-8222-222222222222",
  ],
  ownerless: [] as string[],
  orders: [] as any[],
  ordersUnderLock: null as any[] | null,
  livePages: 0,
  linkedEvents: 0,
  eventHits: [] as string[],
  messages: [] as any[],
  contactIds: ["contact-1"],
  left: 0,
  exists: new Set<string>(),
  photoKeys: [] as string[],
  inTransaction: false,
  callsInTransaction: [] as string[],
  otherRequests: [] as any[],
  payments: null as null | (() => void),
}));

const r2 = vi.hoisted(() => ({
  deletePrefix: vi.fn(),
  deleteKeyChecked: vi.fn(),
  countPrefix: vi.fn(),
  objectExists: vi.fn(),
}));
const mail = vi.hoisted(() => ({ erased: vi.fn() }));

vi.mock("../../src/config/env.js", () => ({
  config: { r2: { publicUrlBase: "https://media.example.test" } },
}));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/lib/razorpay.js", () => ({ razorpay: {} }));
vi.mock("../../src/lib/r2.js", () => ({
  ...r2,
  pdfKeyFor: (id: string) => `pdfs/${id}.pdf`,
}));
vi.mock("../../src/services/notification.service.js", () => ({
  notifyDataErased: mail.erased,
}));
vi.mock("../../src/lib/prisma.js", () => {
  const write = (op: string, result: any = { count: 1 }) =>
    vi.fn(async (args: any) => {
      world.writes.push({ op, args });
      world.events.push(op);
      return result;
    });
  const sqlOf = (strings: TemplateStringsArray) => strings.join("?");
  const prisma: any = {
    dataRequest: {
      findUnique: vi.fn(async () => world.request),
      findMany: vi.fn(async (args: any) =>
        args.where.id ? world.otherRequests : [{ id: "req-1" }]
      ),
      update: write("dataRequest.update"),
      updateMany: vi.fn(async (args: any) => {
        world.writes.push({ op: "dataRequest.updateMany", args });
        return { count: args.data.status === "RUNNING" ? world.claimCount : 1 };
      }),
    },
    user: {
      findUnique: vi.fn(async () => ({ role: world.role })),
      updateMany: write("user.updateMany"),
    },
    orderSession: {
      findMany: vi.fn(async () => world.sessionIds.map((id) => ({ id }))),
      findUnique: vi.fn(async () => ({
        rawPhotoUrls: world.photoKeys,
        bestPhotoUrl: null,
        pageVersions: [],
      })),
      updateMany: write("orderSession.updateMany"),
    },
    orderRefund: {
      findMany: vi.fn(async () => []),
      updateMany: write("orderRefund.updateMany"),
    },
    extraPaymentRefund: { updateMany: write("extraPaymentRefund.updateMany") },
    paidPreview: {
      updateMany: write("paidPreview.updateMany"),
      findMany: vi.fn(async () => [
        { razorpayOrderId: "order_preview", supersededRazorpayOrderIds: ["order_preview_old"] },
      ]),
    },
    paidPreviewRefund: { updateMany: write("paidPreviewRefund.updateMany") },
    order: {
      findMany: vi.fn(async () =>
        world.inTransaction && world.ordersUnderLock
          ? world.ordersUnderLock
          : world.orders
      ),
      updateMany: write("order.updateMany"),
    },
    pageVersion: { count: vi.fn(async () => world.livePages) },
    webhookEvent: {
      count: vi.fn(async () => world.linkedEvents),
      update: write("webhookEvent.update"),
    },
    marketingConsent: {
      findUnique: vi.fn(async () => ({ email: "offers@example.com" })),
      updateMany: write("marketingConsent.updateMany"),
    },
    sessionShare: { deleteMany: write("sessionShare.deleteMany") },
    deletionItem: { updateMany: write("deletionItem.updateMany") },
    orderAddressChange: { updateMany: write("orderAddressChange.updateMany") },
    savedAddress: {
      deleteMany: write("savedAddress.deleteMany", { count: 2 }),
    },
    reminderSend: { updateMany: write("reminderSend.updateMany") },
    broadcastRecipient: { deleteMany: write("broadcastRecipient.deleteMany") },
    newsletterSubscriber: {
      deleteMany: write("newsletterSubscriber.deleteMany"),
      count: vi.fn(async () => 0),
    },
    emailUnsubscribeToken: {
      deleteMany: write("emailUnsubscribeToken.deleteMany"),
    },
    emailOptOut: { upsert: write("emailOptOut.upsert") },
    contactEnquiry: { deleteMany: write("contactEnquiry.deleteMany") },
    bookReview: {
      deleteMany: write("bookReview.deleteMany", { count: 1 }),
      count: vi.fn(async () => 0),
    },
    bookReviewLink: { deleteMany: write("bookReviewLink.deleteMany") },
    verification: { deleteMany: write("verification.deleteMany") },
    session: { deleteMany: write("session.deleteMany") },
    account: { deleteMany: write("account.deleteMany") },
    $executeRaw: vi.fn(async (strings: TemplateStringsArray) => {
      world.writes.push({ op: "raw", args: sqlOf(strings) });
      world.events.push("raw");
      return 1;
    }),
    $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
      const sql = sqlOf(strings);
      if (sql.includes("FOR UPDATE")) return [];
      if (sql.includes('"contact_enquiries"'))
        return world.contactIds.map((id) => ({ id }));
      if (sql.includes('FROM "order_sessions" s'))
        return world.ownerless.map((id) => ({ id }));
      if (sql.includes("SELECT DISTINCT"))
        return world.eventHits.map((rid) => ({ rid }));
      if (sql.includes('FROM "webhook_events"')) return world.messages;
      throw new Error(`unexpected query: ${sql}`);
    }),
    $transaction: vi.fn(async (work: any) => {
      world.inTransaction = true;
      try {
        return await work(prisma);
      } finally {
        world.inTransaction = false;
      }
    }),
  };
  return { prisma };
});

import { Prisma } from "../../src/generated/prisma/client.js";
import { prisma } from "../../src/lib/prisma.js";
import {
  findErasureBlockers,
  hashEmail,
  previewErasure,
  recheckErasedFolders,
  refundCache,
  runErasure,
  sweepDataErasure,
  type ErasureDeps,
} from "../../src/services/dataErasure.service.js";

const NOW = new Date("2027-01-10T10:00:00Z");
const [S1, S2] = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
];
const rzp = { fetchPayments: vi.fn(), fetchOrder: vi.fn() };
const deps: ErasureDeps = { now: () => NOW, rzp };

const order = (over: Record<string, unknown> = {}) => ({
  id: "order-1",
  orderSessionId: S1,
  status: "DELIVERED",
  updatedAt: new Date("2026-12-01T00:00:00Z"),
  razorpayOrderId: "rzp_1",
  supersededRazorpayOrderIds: [],
  awbNumber: "AWB1",
  ...over,
});

const request = (over: Record<string, unknown> = {}) => ({
  id: "req-1",
  type: "ERASE",
  status: "SCHEDULED",
  userId: "user-1",
  emailAtRequest: "parent@example.com",
  emailConfirmed: true,
  runAfter: new Date("2027-01-01T00:00:00Z"),
  filesStartedAt: null,
  ...over,
});

const writesOf = (op: string) =>
  world.writes.filter((w) => w.op === op).map((w) => w.args);
const finalStatus = () =>
  [...world.writes]
    .reverse()
    .find((w) => w.op.startsWith("dataRequest.") && w.args.data.status)?.args
    .data;
const noRecordsTouched = () => {
  expect(writesOf("order.updateMany")).toHaveLength(0);
  expect(writesOf("user.updateMany")).toHaveLength(0);
  expect(writesOf("orderSession.updateMany")).toHaveLength(0);
};
const noFilesTouched = () => {
  expect(r2.deletePrefix).not.toHaveBeenCalled();
  expect(r2.deleteKeyChecked).not.toHaveBeenCalled();
};

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(world, {
    writes: [],
    events: [],
    request: request(),
    claimCount: 1,
    role: "USER",
    sessionIds: [S1, S2],
    ownerless: [],
    orders: [order()],
    ordersUnderLock: null,
    livePages: 0,
    linkedEvents: 0,
    eventHits: [],
    messages: [],
    contactIds: ["contact-1"],
    left: 0,
    exists: new Set<string>(),
    photoKeys: [],
    otherRequests: [],
  });
  refundCache.clear();
  rzp.fetchPayments.mockResolvedValue({
    entity: "collection",
    count: 0,
    items: [],
  });
  r2.deletePrefix.mockImplementation(async (bucket: string, prefix: string) => {
    world.events.push(`delete ${bucket} ${prefix}`);
    if (world.inTransaction) world.callsInTransaction.push("deletePrefix");
    return 1;
  });
  r2.countPrefix.mockImplementation(async () => world.left);
  r2.objectExists.mockImplementation(async (_b: string, key: string) =>
    world.exists.has(key)
  );
  r2.deleteKeyChecked.mockImplementation(async (_b: string, key: string) => {
    world.exists.delete(key);
  });
});

describe("runErasure: the whole run", () => {
  it("marks the books first, then deletes files, then empties the rows", async () => {
    world.exists.add(`pdfs/${S1}.pdf`);
    await expect(runErasure("req-1", deps)).resolves.toEqual({
      status: "DONE",
    });

    const firstDelete = world.events.findIndex((e) => e.startsWith("delete "));
    expect(world.events.indexOf("raw")).toBeLessThan(firstDelete);
    expect(world.events.indexOf("order.updateMany")).toBeGreaterThan(
      firstDelete
    );
    for (const id of [S1, S2]) {
      expect(r2.deletePrefix).toHaveBeenCalledWith(
        "private",
        `sessions/${id}/`
      );
      expect(r2.deletePrefix).toHaveBeenCalledWith("public", `sessions/${id}/`);
    }
    expect(r2.deleteKeyChecked).toHaveBeenCalledWith(
      "public",
      `pdfs/${S1}.pdf`
    );
    expect(r2.deleteKeyChecked).toHaveBeenCalledTimes(1);
    expect(world.callsInTransaction).toEqual([]);
    expect(mail.erased).toHaveBeenCalledWith("parent@example.com", []);
  });

  it("deletes a print PDF from the private bucket", async () => {
    r2.objectExists.mockImplementation(async (bucket: string, key: string) =>
      world.exists.has(`${bucket}:${key}`)
    );
    r2.deleteKeyChecked.mockImplementation(async (bucket: string, key: string) => {
      world.exists.delete(`${bucket}:${key}`);
    });
    world.exists.add(`private:pdfs/${S1}.pdf`);
    await expect(runErasure("req-1", deps)).resolves.toEqual({ status: "DONE" });
    expect(r2.deleteKeyChecked).toHaveBeenCalledWith("private", `pdfs/${S1}.pdf`);
    expect(r2.deleteKeyChecked).toHaveBeenCalledTimes(1);
  });

  it("takes only personal columns off orders: no amount, date, number, state, city or pin code", async () => {
    await runErasure("req-1", deps);
    const [{ data }] = writesOf("order.updateMany");
    expect(Object.keys(data).sort()).toEqual(
      [
        "notificationEmail",
        "pdfDownloadExpiry",
        "pdfDownloadUrl",
        "shippingLine1",
        "shippingLine2",
        "shippingName",
        "shippingPhone",
      ].sort()
    );
    expect(Object.values(data).every((v) => v === null)).toBe(true);
    expect((prisma as any).order.delete).toBeUndefined();
    expect((prisma as any).couponRedemption).toBeUndefined();
  });

  it("keeps place fields on a book with an order and clears them on one without", async () => {
    await runErasure("req-1", deps);
    const [withOrder, without] = writesOf("orderSession.updateMany");
    expect(withOrder.where.id.in).toEqual([S1]);
    expect(withOrder.data).not.toHaveProperty("shippingCity");
    expect(withOrder.data).toMatchObject({
      childName: null,
      age: null,
      birthMonth: null,
      rawPhotoUrls: [],
      bestPhotoUrl: null,
    });
    expect(without.where.id.in).toEqual([S2]);
    expect(without.data).toMatchObject({
      shippingCity: null,
      shippingState: null,
      shippingZip: null,
      shippingCountry: null,
    });
  });

  it("empties the account row in place and removes the sign-in records", async () => {
    await runErasure("req-1", deps);
    const [user] = writesOf("user.updateMany");
    expect(user.where).toEqual({ id: "user-1", role: "USER" });
    expect(user.data).toEqual({
      name: "Deleted customer",
      email: "deleted-user-1@invalid.example",
      emailVerified: false,
      image: null,
    });
    expect(writesOf("session.deleteMany")).toEqual([
      { where: { userId: "user-1" } },
    ]);
    expect(writesOf("account.deleteMany")).toEqual([
      { where: { userId: "user-1" } },
    ]);
    expect(writesOf("savedAddress.deleteMany")).toEqual([
      { where: { userId: "user-1" } },
    ]);
    expect(writesOf("emailOptOut.upsert")[0].where.email).toBe(
      "deleted-user-1@invalid.example"
    );
    // Reminder rows stay (they stop a second send), without the address.
    expect(writesOf("reminderSend.updateMany")[0].data).toEqual({
      email: "deleted-user-1@invalid.example",
    });
    expect(writesOf("broadcastRecipient.deleteMany")[0].where.email.in).toEqual(
      ["parent@example.com", "offers@example.com"]
    );
    // The newsletter signup (consent record and pending confirmation link) of both addresses is deleted too.
    expect(writesOf("newsletterSubscriber.deleteMany")).toEqual([
      { where: { email: { in: ["parent@example.com", "offers@example.com"] } } },
    ]);
  });

  it("cuts stored payment messages down and clears the address history", async () => {
    world.messages = [
      {
        id: "evt-1",
        payloadJson: {
          event: "payment.captured",
          payload: {
            payment: {
              entity: {
                id: "pay_1",
                order_id: "rzp_1",
                email: "parent@example.com",
              },
            },
          },
        },
      },
    ];
    await runErasure("req-1", deps);
    expect(writesOf("webhookEvent.update")[0]).toEqual({
      where: { id: "evt-1" },
      data: {
        payloadJson: {
          event: "payment.captured",
          payload: { payment: { entity: { id: "pay_1", order_id: "rzp_1" } } },
        },
      },
    });
    expect(writesOf("orderAddressChange.updateMany")[0].data).toEqual({
      before: {},
      after: {},
      syncNote: null,
    });
  });

  it("records counts only and keeps no readable address on the request", async () => {
    await runErasure("req-1", deps);
    const done = finalStatus();
    expect(done.status).toBe("DONE");
    expect(done.emailAtRequest).toBe(hashEmail("parent@example.com"));
    expect(done.resultJson).toEqual({
      books: 2,
      orders: 1,
      files: 4,
      savedAddresses: 2,
      contactMessages: 1,
      bookReviews: 1,
      paymentMessages: 0,
      recheck: true,
      sessionIds: [S1, S2],
    });
    expect(JSON.stringify(done)).not.toContain("parent@example.com");
  });

  it("deletes the book reviews and review links of the erased books, and nothing else", async () => {
    await runErasure("req-1", deps);
    expect(writesOf("bookReview.deleteMany")[0].where).toEqual({
      orderSessionId: { in: [S1, S2] },
    });
    expect(writesOf("bookReviewLink.deleteMany")[0].where).toEqual({
      orderSessionId: { in: [S1, S2] },
    });
  });

  it("leaves records found by address alone while the address is not proven", async () => {
    world.request = request({ emailConfirmed: false });
    world.ownerless = ["33333333-3333-4333-8333-333333333333"];
    await runErasure("req-1", deps);
    expect(r2.deletePrefix).toHaveBeenCalledTimes(4);
    expect(writesOf("contactEnquiry.deleteMany")[0].where.id.in).toEqual([]);
  });

  it("includes books started without signing in once the address is proven", async () => {
    world.ownerless = ["33333333-3333-4333-8333-333333333333"];
    await runErasure("req-1", deps);
    expect(r2.deletePrefix).toHaveBeenCalledTimes(6);
  });

  it("works for a person with no account", async () => {
    world.request = request({ userId: null });
    world.sessionIds = [];
    world.orders = [];
    await expect(runErasure("req-1", deps)).resolves.toEqual({
      status: "DONE",
    });
    expect(writesOf("user.updateMany")).toHaveLength(0);
    expect(writesOf("account.deleteMany")).toHaveLength(0);
    expect(writesOf("contactEnquiry.deleteMany")[0].where.id.in).toEqual([
      "contact-1",
    ]);
  });
});

describe("runErasure: when it must not run", () => {
  it("does nothing on a finished request", async () => {
    world.request = request({ status: "DONE" });
    await expect(runErasure("req-1", deps)).resolves.toEqual({
      status: "DONE",
    });
    expect(world.writes).toHaveLength(0);
    noFilesTouched();
  });

  it.each(["CANCELLED", "REFUSED"])("refuses a %s request", async (status) => {
    world.request = request({ status });
    await expect(runErasure("req-1", deps)).rejects.toThrow("closed");
    noFilesTouched();
  });

  it("refuses before the waiting period ends, even by a second", async () => {
    world.request = request({ runAfter: new Date(NOW.getTime() + 1000) });
    await expect(runErasure("req-1", deps)).rejects.toThrow("waiting period");
    expect(world.writes).toHaveLength(0);
  });

  it("refuses an export request and an unknown id", async () => {
    world.request = request({ type: "EXPORT" });
    await expect(runErasure("req-1", deps)).rejects.toThrow("not found");
    world.request = null;
    await expect(runErasure("nope", deps)).rejects.toThrow("not found");
  });

  it("leaves a request another run holds", async () => {
    world.claimCount = 0;
    await expect(runErasure("req-1", deps)).resolves.toEqual({
      status: "RUNNING",
    });
    noFilesTouched();
    noRecordsTouched();
  });

  it.each([
    "PAID",
    "GENERATED",
    "CONFIRMED",
    "SHIPROCKET_FAILED",
    "READY_TO_SHIP",
    "SHIPPED",
  ])("waits while an order is %s", async (status) => {
    world.orders = [order({ status })];
    const outcome = await runErasure("req-1", deps);
    expect(outcome.status).toBe("WAITING");
    expect(outcome.blockers?.[0]?.code).toBe("ORDER_NOT_DELIVERED");
    expect(finalStatus().waitReason).toContain("not been delivered");
    noFilesTouched();
    noRecordsTouched();
  });

  it.each(["DELIVERED", "CANCELLED"])(
    "does not wait for a %s order",
    async (status) => {
      world.orders = [order({ status })];
      await expect(runErasure("req-1", deps)).resolves.toEqual({
        status: "DONE",
      });
      expect(rzp.fetchPayments).not.toHaveBeenCalled();
    }
  );

  it("waits on a stored payment event, a fresh checkout, an open payment and a failed check", async () => {
    world.orders = [order({ status: "CREATED" })];
    world.eventHits = ["rzp_1"];
    expect((await runErasure("req-1", deps)).blockers?.[0]?.code).toBe(
      "PAYMENT_OPEN"
    );

    world.eventHits = [];
    world.orders = [
      order({ status: "CREATED", updatedAt: new Date(NOW.getTime() - 60_000) }),
    ];
    expect((await runErasure("req-1", deps)).status).toBe("WAITING");

    world.orders = [order({ status: "CREATED" })];
    rzp.fetchPayments.mockResolvedValue({
      entity: "collection",
      count: 1,
      items: [{ status: "captured", created_at: NOW.getTime() / 1000 }],
    });
    expect((await runErasure("req-1", deps)).status).toBe("WAITING");

    rzp.fetchPayments.mockRejectedValue(new Error("down"));
    expect((await runErasure("req-1", deps)).blockers?.[0]?.message).toContain(
      "could not be checked"
    );
    noFilesTouched();
  });

  it("runs for an abandoned checkout with no payment", async () => {
    world.orders = [order({ status: "CREATED" })];
    await expect(runErasure("req-1", deps)).resolves.toEqual({
      status: "DONE",
    });
  });

  it("waits while a page is being made, and for a team account", async () => {
    world.livePages = 1;
    expect((await runErasure("req-1", deps)).blockers?.[0]?.code).toBe(
      "BOOK_BEING_MADE"
    );
    world.livePages = 0;
    world.role = "SUB_ADMIN";
    expect((await runErasure("req-1", deps)).blockers?.[0]?.code).toBe(
      "STAFF_ACCOUNT"
    );
    noFilesTouched();
  });

  it("stops before any file when a payment lands between the check and the lock", async () => {
    world.orders = [order({ status: "CREATED" })];
    world.ordersUnderLock = [order({ status: "PAID" })];
    await expect(runErasure("req-1", deps)).resolves.toMatchObject({
      status: "WAITING",
    });
    expect(world.events).not.toContain("raw");
    noFilesTouched();
    noRecordsTouched();
  });
});

describe("runErasure: failures", () => {
  it("leaves every row alone when storage fails, and finishes on the next run", async () => {
    r2.deletePrefix.mockRejectedValueOnce(new Error("storage down"));
    await expect(runErasure("req-1", deps)).resolves.toEqual({
      status: "FAILED",
    });
    expect(finalStatus().waitReason).toContain("files");
    noRecordsTouched();
    expect(mail.erased).not.toHaveBeenCalled();

    world.request = request({ status: "FAILED", filesStartedAt: NOW });
    await expect(runErasure("req-1", deps)).resolves.toEqual({
      status: "DONE",
    });
  });

  it("fails when files are left after deleting", async () => {
    world.left = 1;
    await expect(runErasure("req-1", deps)).resolves.toEqual({
      status: "FAILED",
    });
    noRecordsTouched();
  });

  it("fails rather than miss a photo recorded outside the book's folder", async () => {
    const key = "sessions/other/photo-1.jpg";
    world.photoKeys = [key];
    world.exists.add(key);
    await expect(runErasure("req-1", deps)).resolves.toEqual({
      status: "FAILED",
    });
    noFilesTouched();
  });

  it("starts over when a new book appears while files are deleted", async () => {
    r2.deletePrefix.mockImplementation(async () => {
      world.sessionIds = [S1, S2, "44444444-4444-4444-8444-444444444444"];
      return 0;
    });
    await expect(runErasure("req-1", deps)).resolves.toEqual({
      status: "FAILED",
    });
    noRecordsTouched();
    expect(mail.erased).not.toHaveBeenCalled();
  });
});

describe("preview and blockers", () => {
  it("lists what would change and changes nothing", async () => {
    Object.assign((prisma as any).orderAddressChange, {
      count: vi.fn(async () => 1),
    });
    Object.assign((prisma as any).savedAddress, {
      count: vi.fn(async () => 2),
    });
    Object.assign((prisma as any).sessionShare, {
      count: vi.fn(async () => 0),
    });
    Object.assign((prisma as any).reminderSend, {
      count: vi.fn(async () => 3),
    });
    Object.assign((prisma as any).broadcastRecipient, {
      count: vi.fn(async () => 1),
    });
    Object.assign((prisma as any).newsletterSubscriber, {
      count: vi.fn(async () => 2),
    });
    world.left = 2;
    const preview = await previewErasure(
      { userId: "user-1", email: "parent@example.com", emailConfirmed: true },
      deps
    );
    expect(preview.changes).toMatchObject({
      books: 2,
      ordersAnonymised: 1,
      emailRecords: 6, // reminders 3, broadcast mails 1, newsletter signups 2
    });
    expect(preview.files).toEqual({ photos: 4, pages: 4, pdfs: 0 });
    expect(preview.blockers).toEqual([]);
    expect(world.writes).toHaveLength(0);
    noFilesTouched();
  });

  it("reports one blocker per order", async () => {
    world.orders = [
      order({ status: "PAID" }),
      order({ id: "order-2", status: "SHIPPED" }),
    ];
    const blockers = await findErasureBlockers(
      { userId: "user-1", email: "a@b.co", emailConfirmed: false },
      deps
    );
    expect(blockers.map((b) => b.orderId)).toEqual(["order-1", "order-2"]);
  });
});

describe("sweepDataErasure", () => {
  it("counts finished runs and throws when one fails", async () => {
    await expect(sweepDataErasure(deps)).resolves.toBe(1);
    r2.deletePrefix.mockRejectedValue(new Error("storage down"));
    await expect(sweepDataErasure(deps)).rejects.toThrow("1 erasure(s) failed");
  });

  it("ignores a request cancelled after it was listed", async () => {
    world.request = request({ status: "CANCELLED" });
    await expect(sweepDataErasure(deps)).resolves.toBe(0);
  });
});

const payments = (...statuses: string[]) => ({
  entity: "collection",
  count: statuses.length,
  items: statuses.map((status) => ({
    status,
    created_at: NOW.getTime() / 1000,
  })),
});
const subject = {
  userId: "user-1",
  email: "parent@example.com",
  emailConfirmed: true,
};

describe("the person's other requests", () => {
  it("keep no readable address or reason, and open ones are closed", async () => {
    world.otherRequests = [
      { id: "e-1", status: "SCHEDULED", emailAtRequest: "parent@example.com" },
      { id: "e-2", status: "REFUSED", emailAtRequest: "old@example.com" },
    ];
    await runErasure("req-1", deps);
    const [open, refused] = writesOf("dataRequest.update").filter((w) =>
      w.where.id.startsWith("e-")
    );
    expect(open).toEqual({
      where: { id: "e-1" },
      data: {
        emailAtRequest: hashEmail("parent@example.com"),
        waitReason: null,
        status: "CANCELLED",
        doneAt: NOW,
      },
    });
    expect(refused.data).toEqual({
      emailAtRequest: hashEmail("old@example.com"),
      waitReason: null,
    });
    expect(
      (prisma as any).dataRequest.findMany.mock.calls[0][0].where.OR
    ).toEqual([
      { userId: "user-1" },
      {
        emailAtRequest: {
          in: ["parent@example.com", "offers@example.com"],
        },
      },
    ]);
  });
});

describe("an address that was never verified", () => {
  it("touches nothing that is found by the address alone, and says so", async () => {
    world.request = request({ emailConfirmed: false });
    await runErasure("req-1", deps);
    expect(writesOf("broadcastRecipient.deleteMany")[0].where.email.in).toEqual(
      []
    );
    expect(writesOf("newsletterSubscriber.deleteMany")[0].where.email.in).toEqual(
      []
    );
    expect(writesOf("reminderSend.updateMany")[0].where.OR[1].email.in).toEqual(
      []
    );
    expect(
      writesOf("emailUnsubscribeToken.deleteMany")[0].where.OR[0].email.in
    ).toEqual([]);
    expect(writesOf("marketingConsent.updateMany").map((w) => w.where)).toEqual(
      [{ userId: "user-1", withdrawnAt: null }, { userId: "user-1" }]
    );
    expect(mail.erased).toHaveBeenCalledWith(
      "parent@example.com",
      expect.arrayContaining(["Contact form messages"])
    );
  });
});

describe("orders that are over without being delivered", () => {
  it("runs when a parcel was delivered after a courier failure", async () => {
    world.orders = [
      order({ status: "SHIPROCKET_FAILED", trackingStatus: "DELIVERED" }),
    ];
    await expect(runErasure("req-1", deps)).resolves.toEqual({
      status: "DONE",
    });
  });

  it.each(["RTO DELIVERED", "LOST", "CANCELED", "RTO IN TRANSIT", null])(
    "waits while it is %s and the money is not given back",
    async (trackingStatus) => {
      world.orders = [order({ status: "SHIPROCKET_FAILED", trackingStatus })];
      rzp.fetchPayments.mockResolvedValue(payments("captured"));
      const outcome = await runErasure("req-1", deps);
      expect(outcome.status).toBe("WAITING");
      expect(outcome.blockers?.[0]?.message).toContain(
        "not been delivered or refunded"
      );
      noFilesTouched();
    }
  );

  it.each(["RTO DELIVERED", "LOST", "CANCELED"])(
    "runs when it is %s and refunded in full",
    async (trackingStatus) => {
      world.orders = [order({ status: "SHIPROCKET_FAILED", trackingStatus })];
      rzp.fetchPayments.mockResolvedValue(payments("refunded"));
      await expect(runErasure("req-1", deps)).resolves.toEqual({
        status: "DONE",
      });
    }
  );

  it.each(["PAID", "CREATED"])(
    "runs for a %s order refunded in full",
    async (status) => {
      world.orders = [order({ status })];
      rzp.fetchPayments.mockResolvedValue(payments("failed", "refunded"));
      await expect(runErasure("req-1", deps)).resolves.toEqual({
        status: "DONE",
      });
    }
  );

  it.each([["captured"], ["refunded", "captured"], []])(
    "keeps a paid order blocked with payments %s",
    async (...statuses) => {
      world.orders = [order({ status: "PAID" })];
      rzp.fetchPayments.mockResolvedValue(payments(...statuses));
      expect((await runErasure("req-1", deps)).status).toBe("WAITING");
      noFilesTouched();
    }
  );

  it("is not blocked by many abandoned checkouts", async () => {
    world.orders = Array.from({ length: 60 }, (_, i) =>
      order({ id: `o-${i}`, status: "CREATED", razorpayOrderId: `rzp_${i}` })
    );
    await expect(findErasureBlockers(subject, deps)).resolves.toEqual([]);
  });

  it("a page view asks nothing about abandoned checkouts, and a refund once", async () => {
    world.orders = [order({ status: "CREATED" })];
    await findErasureBlockers(subject, deps, { live: false });
    expect(rzp.fetchPayments).not.toHaveBeenCalled();

    world.orders = [order({ status: "PAID" })];
    rzp.fetchPayments.mockResolvedValue(payments("refunded"));
    await findErasureBlockers(subject, deps, { live: false });
    await expect(
      findErasureBlockers(subject, deps, { live: false })
    ).resolves.toEqual([]);
    expect(rzp.fetchPayments).toHaveBeenCalledTimes(1);
  });
});

describe("a payment landing while the files are deleted", () => {
  it("leaves every record and waits", async () => {
    world.orders = [order({ status: "CREATED" })];
    r2.deletePrefix.mockImplementation(async () => {
      world.orders = [order({ status: "PAID" })];
      return 0;
    });
    await expect(runErasure("req-1", deps)).resolves.toMatchObject({
      status: "WAITING",
    });
    noRecordsTouched();
    expect(mail.erased).not.toHaveBeenCalled();
  });
});

describe("retries", () => {
  it("counts a failed run", async () => {
    world.request = request({ status: "FAILED", attempts: 4 });
    r2.deletePrefix.mockRejectedValue(new Error("storage down"));
    await runErasure("req-1", deps);
    expect(finalStatus()).toMatchObject({ attempts: 5 });
    expect(finalStatus().waitReason).toContain("by hand");
  });

  it("does not retry a file recorded outside the folder", async () => {
    world.photoKeys = ["sessions/other/photo-1.jpg"];
    world.exists.add("sessions/other/photo-1.jpg");
    await runErasure("req-1", deps);
    expect(finalStatus()).toMatchObject({ attempts: 5 });
    expect(finalStatus().waitReason).toContain("outside the book's folder");
  });

  it("the sweep takes failed requests only below the limit, one a run", async () => {
    await sweepDataErasure(deps);
    const [args] = (prisma as any).dataRequest.findMany.mock.calls[0];
    expect(args.take).toBe(1);
    expect(args.where.OR).toContainEqual({
      status: "FAILED",
      attempts: { lt: 5 },
    });
  });
});

describe("an order the gateway does not know", () => {
  const unknown = { statusCode: 400 };

  it("counts as closed when no payment message is stored", async () => {
    world.orders = [order({ status: "CREATED" })];
    rzp.fetchPayments.mockRejectedValue(unknown);
    await expect(runErasure("req-1", deps)).resolves.toEqual({
      status: "DONE",
    });
  });

  it.each(["event", "linked", "PAID"])("stays blocked with %s", async (why) => {
    world.orders = [order({ status: why === "PAID" ? "PAID" : "CREATED" })];
    if (why === "event") world.eventHits = ["rzp_1"];
    if (why === "linked") world.linkedEvents = 1;
    rzp.fetchPayments.mockRejectedValue(unknown);
    expect((await runErasure("req-1", deps)).status).toBe("WAITING");
    noFilesTouched();
  });

  it("stays blocked when an older payment order of it was paid", async () => {
    world.orders = [
      order({ status: "CREATED", supersededRazorpayOrderIds: ["rzp_old"] }),
    ];
    rzp.fetchPayments.mockImplementation(async (id: string) => {
      if (id === "rzp_old") return payments("captured");
      throw unknown;
    });
    expect((await runErasure("req-1", deps)).status).toBe("WAITING");
    noFilesTouched();
  });
});

describe("emptying the folders once more", () => {
  const due = () =>
    (prisma as any).dataRequest.findMany.mockResolvedValueOnce([
      { id: "req-1", resultJson: { books: 1, recheck: true, sessionIds: [S1] } },
    ]);

  it("is asked for by the finished run", async () => {
    await runErasure("req-1", deps);
    expect(finalStatus().resultJson).toMatchObject({
      recheck: true,
      sessionIds: [S1, S2],
    });
  });

  it("deletes both folders of finished runs after a wait, once", async () => {
    due();
    await expect(recheckErasedFolders(deps)).resolves.toBe(1);
    const [args] = (prisma as any).dataRequest.findMany.mock.calls[0];
    expect(args.where.doneAt.lte).toEqual(
      new Date(NOW.getTime() - 15 * 60 * 1000)
    );
    expect(world.events).toContain(`delete private sessions/${S1}/`);
    expect(world.events).toContain(`delete public sessions/${S1}/`);
    expect(writesOf("dataRequest.update")[0].data.resultJson).toEqual({
      books: 1,
      recheck: false,
      lateFiles: 2,
    });
  });

  it("keeps the request due when storage fails", async () => {
    due();
    r2.deletePrefix.mockRejectedValue(new Error("storage down"));
    await expect(recheckErasedFolders(deps)).resolves.toBe(0);
    expect(world.writes).toHaveLength(0);
  });
});

describe("an unfinished refund", () => {
  const row = (status: string, refunded = 0) => ({
    orderId: "order-1",
    status,
    order: { amount: new Prisma.Decimal(10), refundedAmount: new Prisma.Decimal(refunded) },
  });
  const refundFind = () => (prisma as any).orderRefund.findMany;

  it("blocks erasure and asks only for rows that are still open", async () => {
    world.orders = [order()];
    refundFind().mockResolvedValue([row("REQUESTED")]);
    rzp.fetchPayments.mockResolvedValue({ items: [{ status: "captured" }], count: 1 });
    const blockers = await findErasureBlockers(subject, deps, { live: true });
    expect(blockers.map((b) => b.code)).toEqual(["REFUND_UNFINISHED"]);
    expect(refundFind().mock.calls[0][0].where.OR).toEqual([
      { status: { in: ["REQUESTED", "PENDING"] } },
      { status: "FAILED", closedAt: null },
    ]);
  });

  it("does not block for a failed one once the order is paid back in full", async () => {
    world.orders = [order()];
    refundFind().mockResolvedValue([row("FAILED", 10)]);
    expect(await findErasureBlockers(subject, deps, { live: true })).toEqual([]);
  });

  it("run and preview agree when Razorpay shows the money all returned", async () => {
    world.orders = [order()];
    refundFind().mockImplementation(async (args: any) =>
      args.where.orderId.in.includes("order-1") ? [row("REQUESTED")] : []
    );
    rzp.fetchPayments.mockResolvedValue({ items: [{ status: "refunded" }], count: 1 });
    expect(await findErasureBlockers(subject, deps, { live: true })).toEqual([]);
    expect(await runErasure("req-1", deps)).toEqual({ status: "DONE" });
  });

  it("erasure clears the free text of cancellations and refunds", async () => {
    world.orders = [order()];
    refundFind().mockResolvedValue([]);
    await runErasure("req-1", deps);
    expect(writesOf("orderRefund.updateMany")[0].data).toEqual({
      reason: null,
      failureReason: null,
    });
    // The refunds of replaced payments too: an admin's closing note sits in their failure reason.
    expect(writesOf("extraPaymentRefund.updateMany")[0]).toMatchObject({
      where: { orderId: { in: expect.any(Array) } },
      data: { failureReason: null },
    });
    expect(
      writesOf("order.updateMany").some((w) => w.data.cancelReason === null)
    ).toBe(true);
  });
});

describe("payment messages of preview fees", () => {
  it("are looked up and cut down with the order's own, replaced payment orders included", async () => {
    await runErasure("req-1", deps);
    const { prisma } = await import("../../src/lib/prisma.js");
    const search = vi
      .mocked(prisma.$queryRaw)
      .mock.calls.find(([sql]) => (sql as unknown as string[]).join("?").includes('FROM "webhook_events"')
        && !(sql as unknown as string[]).join("?").includes("SELECT DISTINCT"));
    expect(JSON.stringify(search?.slice(1))).toContain("order_preview_old");
  });
});
