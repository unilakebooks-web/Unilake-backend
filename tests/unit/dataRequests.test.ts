import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({
  userFind: vi.fn(),
  find: vi.fn(),
  findUnique: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  updateMany: vi.fn(),
  lock: vi.fn(),
  deleteMany: vi.fn(),
  records: vi.fn(),
}));
const other = vi.hoisted(() => ({
  build: vi.fn(),
  blockers: vi.fn(),
  preview: vi.fn(),
  requested: vi.fn(),
  refused: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", () => {
  const prisma: any = {
    user: { findUnique: db.userFind },
    dataRequest: {
      findFirst: db.find,
      findUnique: db.findUnique,
      create: db.create,
      update: db.update,
      updateMany: db.updateMany,
      deleteMany: db.deleteMany,
    },
    $executeRaw: db.lock,
    $transaction: (work: any) => work(prisma),
  };
  return { prisma };
});
vi.mock("../../src/services/dataSubject.service.js", () => ({
  hasRecordsForAddress: db.records,
}));
vi.mock("../../src/services/dataExport.service.js", () => ({
  buildDataExport: other.build,
}));
vi.mock("../../src/services/dataErasure.service.js", () => ({
  defaultErasureDeps: { now: () => new Date("2027-01-10T10:00:00Z"), rzp: {} },
  findErasureBlockers: other.blockers,
  previewErasure: other.preview,
  subjectOfRequest: (r: any) => ({
    userId: r.userId,
    email: r.emailAtRequest,
    emailConfirmed: r.emailConfirmed,
  }),
}));
vi.mock("../../src/services/notification.service.js", () => ({
  notifyDataErasureRequested: other.requested,
  notifyDataErasureRefused: other.refused,
}));

import {
  cancelOwnErasure,
  createAdminDataRequest,
  exportDataRequest,
  exportOwnData,
  previewDataRequest,
  refuseDataRequest,
  requestOwnErasure,
} from "../../src/services/dataRequest.service.js";
import {
  createDataRequestSchema,
  listDataRequestsQuerySchema,
  requestErasureSchema,
  runErasureSchema,
} from "../../src/validators/dataRequest.schema.js";

const NOW = new Date("2027-01-10T10:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

beforeEach(() => {
  vi.clearAllMocks();
  db.userFind.mockResolvedValue({
    id: "user-1",
    email: "Parent@Example.com",
    emailVerified: true,
  });
  db.find.mockResolvedValue(null);
  db.create.mockImplementation(async ({ data }: any) => ({
    id: "req-1",
    status: "SCHEDULED",
    ...data,
  }));
  db.updateMany.mockResolvedValue({ count: 1 });
  other.blockers.mockResolvedValue([]);
  other.build.mockResolvedValue({ version: 1 });
  db.records.mockResolvedValue(true);
});

describe("requestOwnErasure", () => {
  it("records a 30 day due date and a 7 day wait, and mails the customer", async () => {
    const result = await requestOwnErasure("user-1");
    const { data } = db.create.mock.calls[0]![0];
    expect(data.dueAt.getTime() - NOW.getTime()).toBe(30 * DAY);
    expect(data.runAfter.getTime() - NOW.getTime()).toBe(7 * DAY);
    expect(data).toMatchObject({
      userId: "user-1",
      emailAtRequest: "parent@example.com",
      emailConfirmed: true,
    });
    expect(db.lock).toHaveBeenCalled();
    expect(other.requested).toHaveBeenCalledWith(
      "parent@example.com",
      data.runAfter
    );
    expect(result).toMatchObject({ status: "SCHEDULED", canCancel: true });
    expect(result).not.toHaveProperty("emailAtRequest");
  });

  it("does not treat an unverified address as proven", async () => {
    db.userFind.mockResolvedValue({
      email: "x@example.com",
      emailVerified: false,
    });
    await requestOwnErasure("user-1");
    expect(db.create.mock.calls[0]![0].data.emailConfirmed).toBe(false);
  });

  it("is refused with the reason while something blocks it", async () => {
    other.blockers.mockResolvedValue([
      {
        code: "ORDER_NOT_DELIVERED",
        message: "An order has not been delivered yet.",
      },
    ]);
    await expect(requestOwnErasure("user-1")).rejects.toThrow(
      "has not been delivered"
    );
    expect(db.create).not.toHaveBeenCalled();
    expect(other.requested).not.toHaveBeenCalled();
  });

  it("is refused while one is open", async () => {
    db.find.mockResolvedValue({ id: "req-0" });
    await expect(requestOwnErasure("user-1")).rejects.toThrow("already asked");
    expect(db.create).not.toHaveBeenCalled();
  });
});

describe("cancel and refuse", () => {
  it("cancels only the caller's own request that has not started deleting", async () => {
    await cancelOwnErasure("user-1");
    expect(db.updateMany.mock.calls[0]![0].where).toMatchObject({
      userId: "user-1",
      filesStartedAt: null,
    });
    // A finished date is what keeps it below the open requests in the admin list.
    expect(db.updateMany.mock.calls[0]![0].data.doneAt).toBeInstanceOf(Date);
  });

  it("cannot cancel when there is nothing to cancel", async () => {
    db.updateMany.mockResolvedValue({ count: 0 });
    await expect(cancelOwnErasure("user-1")).rejects.toThrow("no request");
  });

  it("refuses with a reason and tells the person", async () => {
    db.findUnique.mockResolvedValue({
      id: "req-1",
      type: "ERASE",
      emailAtRequest: "a@b.co",
    });
    await refuseDataRequest("req-1", "Not your address", "admin-1");
    expect(other.refused).toHaveBeenCalledWith(
      "a@b.co",
      "ERASE",
      "Not your address"
    );
    expect(db.updateMany.mock.calls[0]![0].data.doneAt).toBeInstanceOf(Date);
  });

  it("cannot refuse once deletion has started", async () => {
    db.findUnique.mockResolvedValue({
      id: "req-1",
      type: "ERASE",
      emailAtRequest: "a@b.co",
    });
    db.updateMany.mockResolvedValue({ count: 0 });
    await expect(refuseDataRequest("req-1", "no", "admin-1")).rejects.toThrow(
      "no longer"
    );
    expect(other.refused).not.toHaveBeenCalled();
  });
});

describe("export", () => {
  it("takes the day's download under a lock before building, then marks it done", async () => {
    await expect(exportOwnData("user-1", NOW)).resolves.toEqual({ version: 1 });
    expect(other.build.mock.calls[0]![0]).toMatchObject({ userId: "user-1" });
    expect(db.create.mock.calls[0]![0].data).toMatchObject({
      type: "EXPORT",
      status: "RUNNING",
    });
    expect(db.lock.mock.invocationCallOrder[0]!).toBeLessThan(
      db.create.mock.invocationCallOrder[0]!
    );
    expect(db.create.mock.invocationCallOrder[0]!).toBeLessThan(
      other.build.mock.invocationCallOrder[0]!
    );
    expect(db.updateMany.mock.calls[0]![0].data).toMatchObject({
      status: "DONE",
    });
  });

  it("allows one a day", async () => {
    db.find.mockResolvedValue({
      requestedAt: new Date(NOW.getTime() - DAY + 60_000),
    });
    await expect(exportOwnData("user-1", NOW)).rejects.toMatchObject({
      statusCode: 429,
      retryAfterSeconds: 60,
    });
    expect(other.build).not.toHaveBeenCalled();
  });

  it("a failed copy does not use up the day", async () => {
    other.build.mockRejectedValue(new Error("db"));
    await expect(exportOwnData("user-1", NOW)).rejects.toThrow("db");
    expect(db.deleteMany).toHaveBeenCalledWith({ where: { id: "req-1" } });
  });

  it("closes an export request when the team downloads it", async () => {
    db.findUnique.mockResolvedValue({
      id: "req-1",
      type: "EXPORT",
      status: "SCHEDULED",
      emailAtRequest: "a@b.co",
    });
    await exportDataRequest("req-1", "admin-1", NOW);
    expect(db.updateMany.mock.calls[0]![0].data).toMatchObject({
      status: "DONE",
      handledBy: "admin-1",
    });
  });

  it.each([
    ["ERASE", "DONE"],
    ["EXPORT", "REFUSED"],
    ["ERASE", "CANCELLED"],
  ])("gives no copy for a %s request that is %s", async (type, status) => {
    db.findUnique.mockResolvedValue({ type, status });
    await expect(exportDataRequest("req-1", "admin-1", NOW)).rejects.toThrow();
    expect(other.build).not.toHaveBeenCalled();
  });
});

describe("admin requests", () => {
  const input = {
    email: "parent@example.com",
    type: "ERASE" as const,
    confirmedControl: true as const,
  };

  it("links the account with that address and counts the address as proven", async () => {
    await createAdminDataRequest(input, "admin-1", NOW);
    expect(db.create.mock.calls[0]![0].data).toMatchObject({
      userId: "user-1",
      emailConfirmed: true,
      handledBy: "admin-1",
    });
  });

  it("works without an account", async () => {
    db.userFind.mockResolvedValue(null);
    await createAdminDataRequest(input, "admin-1", NOW);
    expect(db.create.mock.calls[0]![0].data.userId).toBeNull();
  });

  it("tells the account address about a request recorded for it", async () => {
    await createAdminDataRequest(input, "admin-1", NOW);
    expect(other.requested).toHaveBeenCalledWith(
      "parent@example.com",
      expect.any(Date)
    );
  });

  it("does not report success for an address nothing is held under", async () => {
    db.userFind.mockResolvedValue(null);
    db.records.mockResolvedValue(false);
    await expect(createAdminDataRequest(input, "admin-1", NOW)).rejects.toThrow(
      "No data is held"
    );
    expect(db.create).not.toHaveBeenCalled();
    expect(other.requested).not.toHaveBeenCalled();
  });

  it("upgrades the customer's own unproven request instead of making a second", async () => {
    db.find.mockResolvedValue({ id: "req-0", emailConfirmed: false });
    await createAdminDataRequest(input, "admin-1", NOW);
    expect(db.create).not.toHaveBeenCalled();
    expect(db.update.mock.calls[0]![0].data).toMatchObject({
      emailConfirmed: true,
    });
  });

  it("refuses a second open request", async () => {
    db.find.mockResolvedValue({ id: "req-0", emailConfirmed: true });
    await expect(createAdminDataRequest(input, "admin-1", NOW)).rejects.toThrow(
      "already open"
    );
  });

  it("previews only an erasure that is not finished", async () => {
    db.findUnique.mockResolvedValue({ type: "EXPORT", status: "SCHEDULED" });
    await expect(previewDataRequest("req-1")).rejects.toThrow(
      "nothing to preview"
    );
    db.findUnique.mockResolvedValue(null);
    await expect(previewDataRequest("req-1")).rejects.toThrow("not found");
  });
});

describe("validators", () => {
  it("need the exact word", () => {
    expect(requestErasureSchema.safeParse({ confirm: "DELETE" }).success).toBe(
      true
    );
    expect(requestErasureSchema.safeParse({ confirm: "delete" }).success).toBe(
      false
    );
    expect(requestErasureSchema.safeParse({}).success).toBe(false);
    expect(
      requestErasureSchema.safeParse({ confirm: "DELETE", userId: "other" })
        .success
    ).toBe(false);
    expect(runErasureSchema.safeParse({ confirm: "ERASE" }).success).toBe(true);
    expect(runErasureSchema.safeParse({ confirm: true }).success).toBe(false);
  });

  it("an admin request needs the confirmation and a real address", () => {
    const ok = { email: " A@B.co ", type: "ERASE", confirmedControl: true };
    expect(createDataRequestSchema.parse(ok).email).toBe("a@b.co");
    expect(
      createDataRequestSchema.safeParse({ ...ok, confirmedControl: false })
        .success
    ).toBe(false);
    expect(
      createDataRequestSchema.safeParse({ ...ok, email: "nope" }).success
    ).toBe(false);
  });

  it("list paging is capped", () => {
    expect(listDataRequestsQuerySchema.parse({})).toEqual({
      page: 1,
      pageSize: 20,
    });
    expect(
      listDataRequestsQuerySchema.safeParse({ pageSize: 1000 }).success
    ).toBe(false);
  });
});
