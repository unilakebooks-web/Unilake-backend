import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  orderSession: { findUnique: vi.fn(), updateMany: vi.fn() },
  sessionPage: { findMany: vi.fn() },
  order: { findUnique: vi.fn() },
  pageVersion: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    groupBy: vi.fn(),
    createMany: vi.fn(),
    deleteMany: vi.fn(),
    count: vi.fn(),
    create: vi.fn(),
  },
  $transaction: vi.fn(),
}));
const r2Mock = vi.hoisted(() => ({
  getObjectInfo: vi.fn(),
  readObjectHead: vi.fn(),
  deleteFile: vi.fn(),
  getSignedUploadUrl: vi.fn(),
}));
const queueMock = vi.hoisted(() => ({ addBulk: vi.fn(), add: vi.fn() }));
const limitMock = vi.hoisted(() => ({
  hitLimit: vi.fn(),
  reservePreviewJobs: vi.fn(),
  releasePreviewJobs: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/lib/r2.js", () => r2Mock);
vi.mock("../../src/services/notification.service.js", () => ({}));
vi.mock("../../src/utils/usageLimiter.js", () => limitMock);
vi.mock("../../src/jobs/queues.js", () => ({
  sdGenerationQueue: queueMock,
  shiprocketQueue: queueMock,
  pdfCompilationQueue: queueMock,
}));

import {
  changePhotoAfterPayment,
  createPhotoChangeUploadUrl,
  maybeMarkPaidReady,
  regeneratePage,
  sendToPrint,
} from "../../src/services/session.service.js";
import { MAX_PHOTO_CHANGES_AFTER_PAYMENT } from "../../src/config/generation.js";
import {
  ConflictError,
  ForbiddenError,
  ValidationError,
} from "../../src/utils/errors.js";

const OLD_KEY = "sessions/s1/photo-1.jpg";
const NEW_KEY = "sessions/s1/photo-2.jpg";
const jpegHead = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46]);

type Overrides = Record<string, unknown>;

function paidBook(over: Overrides = {}, order: Overrides = {}) {
  return {
    id: "s1",
    userId: "u1",
    isSample: false,
    status: "PAID_PAGES_READY",
    photoChangesUsed: 0,
    bestPhotoUrl: OLD_KEY,
    rawPhotoUrls: [OLD_KEY],
    filesDeletedAt: null,
    photoDeletedAt: null,
    expiresAt: new Date(Date.now() + 3600_000),
    order: { status: "GENERATED", cancelRequestedAt: null, ...order },
    ...over,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  prismaMock.orderSession.findUnique.mockResolvedValue(paidBook());
  prismaMock.orderSession.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.pageVersion.findFirst.mockResolvedValue(null);
  prismaMock.sessionPage.findMany.mockResolvedValue([
    { pageId: "p1", page: { pageNumber: 1 } },
    { pageId: "p2", page: { pageNumber: 2 } },
  ]);
  // Page 1 has variants 0 to 2, page 2 has 0 to 7.
  prismaMock.pageVersion.groupBy.mockResolvedValue([
    { pageId: "p1", _max: { variantIndex: 2 } },
    { pageId: "p2", _max: { variantIndex: 7 } },
  ]);
  prismaMock.pageVersion.createMany.mockResolvedValue({ count: 2 });
  prismaMock.pageVersion.deleteMany.mockResolvedValue({ count: 2 });
  prismaMock.$transaction.mockImplementation(async (arg: unknown) =>
    typeof arg === "function"
      ? (arg as (tx: typeof prismaMock) => unknown)(prismaMock)
      : Promise.all(arg as Promise<unknown>[])
  );
  queueMock.addBulk.mockResolvedValue([]);
  r2Mock.getObjectInfo.mockResolvedValue({ contentLength: 3_000_000 });
  r2Mock.readObjectHead.mockResolvedValue(jpegHead);
  r2Mock.deleteFile.mockResolvedValue(undefined);
  r2Mock.getSignedUploadUrl.mockResolvedValue("https://upload.example/x");
  limitMock.hitLimit.mockResolvedValue({ allowed: true });
});

describe("changePhotoAfterPayment: who and when", () => {
  it("refuses someone who does not own the book, before anything is read from storage", async () => {
    await expect(
      changePhotoAfterPayment("s1", "other-user", NEW_KEY)
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(r2Mock.getObjectInfo).not.toHaveBeenCalled();
    expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a book with no owner", async () => {
    prismaMock.orderSession.findUnique.mockResolvedValue(
      paidBook({ userId: null })
    );
    await expect(
      changePhotoAfterPayment("s1", "u1", NEW_KEY)
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it.each([
    ["CONFIRMED", "sent to print"],
    ["COMPILING_PDF", "sent to print"],
    ["SHIPMENT_QUEUED", "sent to print"],
    ["COMPLETED", "sent to print"],
    ["GENERATING_PAID", "still being made"],
    ["PAID", "still being made"],
    ["PREVIEW_READY", "paid for"],
    ["AWAITING_PAYMENT", "paid for"],
  ])("refuses a book at %s", async (status, words) => {
    prismaMock.orderSession.findUnique.mockResolvedValue(
      paidBook(
        { status },
        status === "PREVIEW_READY" || status === "AWAITING_PAYMENT"
          ? { status: "CREATED" }
          : {}
      )
    );
    await expect(changePhotoAfterPayment("s1", "u1", NEW_KEY)).rejects.toThrow(
      new RegExp(words)
    );
    expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
    expect(queueMock.addBulk).not.toHaveBeenCalled();
  });

  it("refuses a cancelled order and one with a cancel request", async () => {
    prismaMock.orderSession.findUnique.mockResolvedValue(
      paidBook({}, { status: "CANCELLED" })
    );
    await expect(changePhotoAfterPayment("s1", "u1", NEW_KEY)).rejects.toThrow(
      /cancelled/
    );
    prismaMock.orderSession.findUnique.mockResolvedValue(
      paidBook({}, { cancelRequestedAt: new Date() })
    );
    await expect(changePhotoAfterPayment("s1", "u1", NEW_KEY)).rejects.toThrow(
      /cancelled/
    );
    expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
  });

  it("refuses when the files of the book were deleted", async () => {
    prismaMock.orderSession.findUnique.mockResolvedValue(
      paidBook({ photoDeletedAt: new Date() })
    );
    await expect(changePhotoAfterPayment("s1", "u1", NEW_KEY)).rejects.toThrow(
      /deleted/
    );
  });

  it("says plainly when all the changes are used", async () => {
    prismaMock.orderSession.findUnique.mockResolvedValue(
      paidBook({ photoChangesUsed: MAX_PHOTO_CHANGES_AFTER_PAYMENT })
    );
    await expect(changePhotoAfterPayment("s1", "u1", NEW_KEY)).rejects.toThrow(
      `You have used all ${MAX_PHOTO_CHANGES_AFTER_PAYMENT} photo changes for this book.`
    );
    expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
  });

  it("refuses while a page is still being made", async () => {
    prismaMock.pageVersion.findFirst.mockResolvedValue({ id: "v9" });
    await expect(
      changePhotoAfterPayment("s1", "u1", NEW_KEY)
    ).rejects.toBeInstanceOf(ConflictError);
    expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a book of an admin sample", async () => {
    prismaMock.orderSession.findUnique.mockResolvedValue(
      paidBook({ isSample: true })
    );
    await expect(
      changePhotoAfterPayment("s1", "u1", NEW_KEY)
    ).rejects.toBeInstanceOf(ConflictError);
  });
});

describe("changePhotoAfterPayment: the uploaded file", () => {
  it("refuses a key from another book", async () => {
    await expect(
      changePhotoAfterPayment("s1", "u1", "sessions/other/photo-2.jpg")
    ).rejects.toBeInstanceOf(ValidationError);
    expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
  });

  it("refuses the photo the book already uses", async () => {
    await expect(changePhotoAfterPayment("s1", "u1", OLD_KEY)).rejects.toThrow(
      /different photo/
    );
  });

  it("deletes and refuses a file that is not a real photo", async () => {
    r2Mock.readObjectHead.mockResolvedValue(Buffer.from("not an image"));
    await expect(
      changePhotoAfterPayment("s1", "u1", NEW_KEY)
    ).rejects.toBeInstanceOf(ValidationError);
    expect(r2Mock.deleteFile).toHaveBeenCalledWith("private", NEW_KEY);
    expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a file that was never uploaded", async () => {
    r2Mock.getObjectInfo.mockResolvedValue(null);
    await expect(changePhotoAfterPayment("s1", "u1", NEW_KEY)).rejects.toThrow(
      /not uploaded/
    );
  });
});

describe("changePhotoAfterPayment: the change itself", () => {
  it("flips the book in one guarded update, counts the change, and queues every page from the new photo", async () => {
    const result = await changePhotoAfterPayment("s1", "u1", NEW_KEY);

    const update = prismaMock.orderSession.updateMany.mock.calls[0]![0];
    expect(update.where).toMatchObject({
      id: "s1",
      status: "PAID_PAGES_READY",
      photoChangesUsed: 0,
      filesDeletedAt: null,
      photoDeletedAt: null,
      order: { is: { status: "GENERATED", cancelRequestedAt: null } },
    });
    expect(update.data).toMatchObject({
      bestPhotoUrl: NEW_KEY,
      rawPhotoUrls: [NEW_KEY],
      status: "GENERATING_PAID",
      photoChangesUsed: { increment: 1 },
    });

    // Every page of the book (free and paid), numbered after its highest variant, tagged with photo 1.
    const rows = prismaMock.pageVersion.createMany.mock.calls[0]![0].data;
    expect(rows).toHaveLength(2);
    expect(rows.map((r: { variantIndex: number }) => r.variantIndex)).toEqual([
      3, 8,
    ]);
    expect(
      rows.every((r: { photoVersion: number }) => r.photoVersion === 1)
    ).toBe(true);

    // Jobs are queued after the commit, one per page, and the old photo is removed.
    expect(queueMock.addBulk).toHaveBeenCalledTimes(1);
    expect(queueMock.addBulk.mock.calls[0]![0]).toHaveLength(2);
    expect(r2Mock.deleteFile).toHaveBeenCalledWith("private", OLD_KEY);
    expect(result).toMatchObject({
      queued: true,
      pages: 2,
      photoChangesUsed: 1,
      photoChangesMax: MAX_PHOTO_CHANGES_AFTER_PAYMENT,
    });
  });

  it("numbers the next photo from the counter that was read", async () => {
    prismaMock.orderSession.findUnique.mockResolvedValue(
      paidBook({ photoChangesUsed: 2 })
    );
    const result = await changePhotoAfterPayment("s1", "u1", NEW_KEY);
    expect(
      prismaMock.orderSession.updateMany.mock.calls[0]![0].where
        .photoChangesUsed
    ).toBe(2);
    expect(
      prismaMock.pageVersion.createMany.mock.calls[0]![0].data[0]!.photoVersion
    ).toBe(3);
    expect(result.photoChangesUsed).toBe(3);
  });

  it("counts nothing and queues nothing when send to print (or another change) got there first", async () => {
    prismaMock.orderSession.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      changePhotoAfterPayment("s1", "u1", NEW_KEY)
    ).rejects.toBeInstanceOf(ConflictError);
    expect(prismaMock.pageVersion.createMany).not.toHaveBeenCalled();
    expect(queueMock.addBulk).not.toHaveBeenCalled();
    expect(r2Mock.deleteFile).not.toHaveBeenCalledWith("private", OLD_KEY);
  });

  it("undoes the change when the queue fails, so it is not counted", async () => {
    queueMock.addBulk.mockRejectedValue(new Error("redis down"));
    await expect(changePhotoAfterPayment("s1", "u1", NEW_KEY)).rejects.toThrow(
      "redis down"
    );

    const ids = prismaMock.pageVersion.createMany.mock.calls[0]![0].data.map(
      (r: { id: string }) => r.id
    );
    expect(prismaMock.pageVersion.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ids } },
    });
    const undo = prismaMock.orderSession.updateMany.mock.calls[1]![0];
    expect(undo.where).toMatchObject({
      id: "s1",
      status: "GENERATING_PAID",
      photoChangesUsed: 1,
    });
    expect(undo.data).toMatchObject({
      bestPhotoUrl: OLD_KEY,
      rawPhotoUrls: [OLD_KEY],
      status: "PAID_PAGES_READY",
      photoChangesUsed: 0,
    });
    // The earlier photo is kept; the new upload is removed.
    expect(r2Mock.deleteFile).not.toHaveBeenCalledWith("private", OLD_KEY);
    expect(r2Mock.deleteFile).toHaveBeenCalledWith("private", NEW_KEY);
  });
});

describe("createPhotoChangeUploadUrl", () => {
  it("gives an address to the owner of a paid book that may change", async () => {
    const result = await createPhotoChangeUploadUrl("s1", "u1", "jpg");
    expect(result.uploadUrl).toBe("https://upload.example/x");
    expect(result.key).toMatch(/^sessions\/s1\/photo-\d+\.jpg$/);
  });

  it("refuses a stranger, a used-up book and a book sent to print", async () => {
    await expect(
      createPhotoChangeUploadUrl("s1", "x", "jpg")
    ).rejects.toBeInstanceOf(ForbiddenError);
    prismaMock.orderSession.findUnique.mockResolvedValue(
      paidBook({ photoChangesUsed: MAX_PHOTO_CHANGES_AFTER_PAYMENT })
    );
    await expect(
      createPhotoChangeUploadUrl("s1", "u1", "jpg")
    ).rejects.toBeInstanceOf(ConflictError);
    prismaMock.orderSession.findUnique.mockResolvedValue(
      paidBook({ status: "CONFIRMED" })
    );
    await expect(
      createPhotoChangeUploadUrl("s1", "u1", "jpg")
    ).rejects.toBeInstanceOf(ConflictError);
    expect(r2Mock.getSignedUploadUrl).not.toHaveBeenCalled();
  });
});

describe("regeneratePage after a photo change", () => {
  // One total per page over all photos: 8 after payment plus 2 for each photo change.
  function arrange(opts: { photoChangesUsed: number; total: number }) {
    prismaMock.orderSession.findUnique.mockResolvedValue({
      id: "s1",
      status: "PAID_PAGES_READY",
      expiresAt: new Date(Date.now() + 3600_000),
      filesDeletedAt: null,
      photoDeletedAt: null,
      photoChangesUsed: opts.photoChangesUsed,
      order: { status: "GENERATED", cancelRequestedAt: null },
      paidPreview: null,
    });
    (
      prismaMock as unknown as {
        sessionPage: { findFirst: ReturnType<typeof vi.fn> };
      }
    ).sessionPage.findFirst = vi.fn().mockResolvedValue({
      page: { id: "p1", pageNumber: 5 },
      isPreviewPage: true,
    });
    prismaMock.order.findUnique.mockResolvedValue({ status: "GENERATED" });
    prismaMock.pageVersion.count.mockResolvedValue(opts.total);
    prismaMock.pageVersion.create.mockResolvedValue({
      id: "v1",
      variantIndex: opts.total,
    });
  }

  it.each([
    [0, 7, true],
    [0, 8, false],
    [1, 10, true],
    [1, 11, false],
    [2, 13, true],
    [2, 14, false],
    [3, 16, true],
    [3, 17, false],
  ])(
    "with %i photo changes and %i variants made so far, a new try is allowed: %s",
    async (used, total, allowed) => {
      arrange({ photoChangesUsed: used, total });
      if (allowed) {
        await regeneratePage("s1", 5);
        expect(
          prismaMock.pageVersion.create.mock.calls[0]![0].data
        ).toMatchObject({
          variantIndex: total,
          photoVersion: used,
        });
      } else {
        await expect(regeneratePage("s1", 5)).rejects.toThrow(
          `Maximum regenerations (${8 + 3 * used}) already reached for page 5`
        );
        expect(prismaMock.pageVersion.create).not.toHaveBeenCalled();
      }
    }
  );

  it("counts every page of the book, hidden ones included: the cost is the same whichever photo made it", async () => {
    arrange({ photoChangesUsed: 1, total: 11 });
    await expect(regeneratePage("s1", 5)).rejects.toBeInstanceOf(ConflictError);
    // One count over all rows of the page, none narrowed to one photo.
    expect(
      prismaMock.pageVersion.count.mock.calls.every(
        (c) => c[0].where.photoVersion === undefined
      )
    ).toBe(true);
  });
});

describe("a further change after every new page failed", () => {
  const failed = (over: Overrides = {}) =>
    paidBook({ status: "FAILED", photoChangesUsed: 1, ...over });

  beforeEach(() => {
    prismaMock.orderSession.findUnique.mockResolvedValue(failed());
    // No ready page of the current photo.
    prismaMock.pageVersion.findFirst.mockImplementation(
      async (args: { where: { status?: unknown } }) =>
        args.where.status === "SD_READY" ? null : null
    );
  });

  it("is allowed and does not use another change", async () => {
    const result = await changePhotoAfterPayment("s1", "u1", NEW_KEY);

    const update = prismaMock.orderSession.updateMany.mock.calls[0]![0];
    expect(update.where).toMatchObject({
      id: "s1",
      status: "FAILED",
      photoChangesUsed: 1,
      order: { is: { status: "GENERATED", cancelRequestedAt: null } },
    });
    expect(update.data.status).toBe("GENERATING_PAID");
    expect(update.data.photoChangesUsed).toBeUndefined();
    // The new pages carry the same photo number, the earlier failed ones stay as they are.
    const rows = prismaMock.pageVersion.createMany.mock.calls[0]![0].data;
    expect(
      rows.every((r: { photoVersion: number }) => r.photoVersion === 1)
    ).toBe(true);
    expect(rows.map((r: { variantIndex: number }) => r.variantIndex)).toEqual([
      3, 8,
    ]);
    expect(result.photoChangesUsed).toBe(1);
    expect(queueMock.addBulk).toHaveBeenCalledTimes(1);
  });

  it("is allowed even when all the changes are already used", async () => {
    prismaMock.orderSession.findUnique.mockResolvedValue(
      failed({ photoChangesUsed: MAX_PHOTO_CHANGES_AFTER_PAYMENT })
    );
    const result = await changePhotoAfterPayment("s1", "u1", NEW_KEY);
    expect(result.photoChangesUsed).toBe(MAX_PHOTO_CHANGES_AFTER_PAYMENT);
    expect(
      prismaMock.orderSession.updateMany.mock.calls[0]![0].data.photoChangesUsed
    ).toBeUndefined();
  });

  it("is race safe: if another call already moved the book, nothing is written or queued", async () => {
    prismaMock.orderSession.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      changePhotoAfterPayment("s1", "u1", NEW_KEY)
    ).rejects.toBeInstanceOf(ConflictError);
    expect(prismaMock.pageVersion.createMany).not.toHaveBeenCalled();
    expect(queueMock.addBulk).not.toHaveBeenCalled();
  });

  it("undoes only its own rows and keeps the book FAILED when the queue fails", async () => {
    queueMock.addBulk.mockRejectedValue(new Error("redis down"));
    await expect(changePhotoAfterPayment("s1", "u1", NEW_KEY)).rejects.toThrow(
      "redis down"
    );
    const ids = prismaMock.pageVersion.createMany.mock.calls[0]![0].data.map(
      (r: { id: string }) => r.id
    );
    expect(prismaMock.pageVersion.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ids } },
    });
    const undo = prismaMock.orderSession.updateMany.mock.calls[1]![0];
    expect(undo.where).toMatchObject({
      status: "GENERATING_PAID",
      photoChangesUsed: 1,
    });
    expect(undo.data).toMatchObject({
      status: "FAILED",
      photoChangesUsed: 1,
      bestPhotoUrl: OLD_KEY,
    });
  });

  it("is refused when a page of the current photo is ready (the book is not failed then)", async () => {
    prismaMock.pageVersion.findFirst.mockImplementation(
      async (args: { where: { status?: unknown } }) =>
        args.where.status === "SD_READY" ? { id: "ready" } : null
    );
    await expect(changePhotoAfterPayment("s1", "u1", NEW_KEY)).rejects.toThrow(
      /contact us/
    );
    expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["a book whose photo was never changed", { photoChangesUsed: 0 }, {}],
    ["an order that is not GENERATED", {}, { status: "PAID" }],
  ])("is refused for %s", async (_name, sessionOver, orderOver) => {
    prismaMock.orderSession.findUnique.mockResolvedValue(
      failed(sessionOver as Overrides)
    );
    prismaMock.orderSession.findUnique.mockResolvedValue({
      ...failed(sessionOver as Overrides),
      order: { status: "GENERATED", cancelRequestedAt: null, ...orderOver },
    });
    await expect(
      changePhotoAfterPayment("s1", "u1", NEW_KEY)
    ).rejects.toBeInstanceOf(ConflictError);
    expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
  });

  it("is still refused for a cancelled order or a deleted photo", async () => {
    prismaMock.orderSession.findUnique.mockResolvedValue(failed({}));
    prismaMock.orderSession.findUnique.mockResolvedValue({
      ...failed(),
      order: { status: "GENERATED", cancelRequestedAt: new Date() },
    });
    await expect(changePhotoAfterPayment("s1", "u1", NEW_KEY)).rejects.toThrow(
      /cancelled/
    );
    prismaMock.orderSession.findUnique.mockResolvedValue(
      failed({ photoDeletedAt: new Date() })
    );
    await expect(changePhotoAfterPayment("s1", "u1", NEW_KEY)).rejects.toThrow(
      /deleted/
    );
  });

  it("gives an upload address in that state too", async () => {
    const result = await createPhotoChangeUploadUrl("s1", "u1", "jpg");
    expect(result.uploadUrl).toBe("https://upload.example/x");
  });
});

describe("maybeMarkPaidReady after a photo change", () => {
  function arrange(photoChangesUsed: number) {
    prismaMock.orderSession.findUnique.mockResolvedValue({ photoChangesUsed });
    prismaMock.sessionPage.findMany.mockResolvedValue([{ pageId: "p1" }]);
    prismaMock.pageVersion.findFirst.mockResolvedValue(null);
    prismaMock.pageVersion.findMany.mockResolvedValue([
      { pageId: "p1", status: "SD_READY" },
    ]);
    prismaMock.orderSession.updateMany.mockResolvedValue({ count: 0 });
  }

  it("looks at every page and only at the pages of the current photo", async () => {
    arrange(2);
    await maybeMarkPaidReady("s1");
    expect(prismaMock.sessionPage.findMany.mock.calls[0]![0].where).toEqual({
      orderSessionId: "s1",
    });
    expect(
      prismaMock.pageVersion.findFirst.mock.calls[0]![0].where
    ).toMatchObject({ photoVersion: 2 });
    expect(
      prismaMock.pageVersion.findMany.mock.calls[0]![0].where
    ).toMatchObject({ photoVersion: 2 });
  });

  it("keeps looking only at the paid pages for a book whose photo was never changed", async () => {
    arrange(0);
    await maybeMarkPaidReady("s1");
    expect(prismaMock.sessionPage.findMany.mock.calls[0]![0].where).toEqual({
      orderSessionId: "s1",
      isPreviewPage: false,
    });
    expect(
      prismaMock.pageVersion.findMany.mock.calls[0]![0].where
    ).toMatchObject({ photoVersion: 0 });
  });
});

describe("sendToPrint after a photo change", () => {
  it("refuses a page made from an earlier photo", async () => {
    prismaMock.orderSession.findUnique.mockResolvedValue({
      id: "s1",
      userId: "u1",
      isSample: false,
      status: "PAID_PAGES_READY",
      photoChangesUsed: 1,
      order: { id: "o1", status: "GENERATED", cancelRequestedAt: null },
      _count: { sessionPages: 1 },
    });
    prismaMock.pageVersion.findFirst.mockResolvedValue(null);
    prismaMock.pageVersion.findMany.mockResolvedValue([
      {
        id: "old",
        variantIndex: 0,
        status: "SD_READY",
        pageId: "p1",
        photoVersion: 0,
        page: { pageNumber: 1 },
      },
    ]);
    await expect(
      sendToPrint("s1", "u1", {
        selections: [{ pageNumber: 1, variantIndex: 0 }],
      })
    ).rejects.toThrow(/earlier photo/);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });
});
