import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  orderSession: { findUnique: vi.fn(), updateMany: vi.fn() },
  sessionPage: { findFirst: vi.fn() },
  order: { findUnique: vi.fn() },
  pageVersion: { count: vi.fn(), create: vi.fn() },
  $transaction: vi.fn(),
}));
const queueMock = vi.hoisted(() => ({ addBulk: vi.fn(), add: vi.fn() }));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/lib/r2.js", () => ({}));
vi.mock("../../src/services/notification.service.js", () => ({}));
vi.mock("../../src/utils/usageLimiter.js", () => ({
  reservePreviewJobs: vi.fn(),
  releasePreviewJobs: vi.fn(),
}));
vi.mock("../../src/jobs/queues.js", () => ({
  sdGenerationQueue: queueMock,
  shiprocketQueue: queueMock,
  pdfCompilationQueue: queueMock,
}));

import { regeneratePage } from "../../src/services/session.service.js";
import { ConflictError } from "../../src/utils/errors.js";

const future = new Date(Date.now() + 60 * 60 * 1000);

function arrange(opts: {
  status: string;
  isPreviewPage: boolean;
  existingVersions?: number;
  orderStatus?: string;
}) {
  prismaMock.orderSession.findUnique.mockResolvedValue({
    id: "s1",
    status: opts.status,
    expiresAt: future,
    filesDeletedAt: null,
    photoDeletedAt: null,
  });
  prismaMock.order.findUnique.mockResolvedValue({
    status: opts.orderStatus ?? "CREATED",
  });
  prismaMock.sessionPage.findFirst.mockResolvedValue({
    page: { id: "p1", pageNumber: 5 },
    isPreviewPage: opts.isPreviewPage,
  });
  prismaMock.pageVersion.count.mockResolvedValue(opts.existingVersions ?? 0);
  prismaMock.pageVersion.create.mockResolvedValue({ id: "v1" });
  prismaMock.$transaction.mockImplementation(
    async (fn: (tx: typeof prismaMock) => unknown) => fn(prismaMock)
  );
  prismaMock.orderSession.updateMany.mockResolvedValue({ count: 0 });
}

describe("regeneratePage and payment", () => {
  beforeEach(() => vi.clearAllMocks());

  it("refuses a paid page while the book is unpaid, and creates nothing", async () => {
    arrange({ status: "PREVIEW_READY", isPreviewPage: false });
    await expect(regeneratePage("s1", 5)).rejects.toBeInstanceOf(ConflictError);
    expect(prismaMock.pageVersion.count).not.toHaveBeenCalled();
    expect(prismaMock.pageVersion.create).not.toHaveBeenCalled();
    expect(queueMock.addBulk).not.toHaveBeenCalled();
  });

  it("refuses a paid page while the preview is still generating", async () => {
    arrange({ status: "GENERATING_PREVIEW", isPreviewPage: false });
    await expect(regeneratePage("s1", 5)).rejects.toBeInstanceOf(ConflictError);
    expect(prismaMock.pageVersion.create).not.toHaveBeenCalled();
  });

  it("refuses a paid page of an unpaid book that failed before payment", async () => {
    arrange({ status: "FAILED", isPreviewPage: false, orderStatus: "CREATED" });
    await expect(regeneratePage("s1", 5)).rejects.toBeInstanceOf(ConflictError);
    expect(prismaMock.pageVersion.create).not.toHaveBeenCalled();
  });

  it("still remakes a free preview page of an unpaid book", async () => {
    arrange({ status: "PREVIEW_READY", isPreviewPage: true });
    await regeneratePage("s1", 5);
    expect(prismaMock.pageVersion.create).toHaveBeenCalledTimes(1);
  });

  it("still remakes a paid page once the book is paid", async () => {
    arrange({ status: "PAID_PAGES_READY", isPreviewPage: false });
    await regeneratePage("s1", 5);
    expect(prismaMock.pageVersion.create).toHaveBeenCalledTimes(1);
  });

  it("still remakes a paid page of a book that failed after payment", async () => {
    arrange({ status: "FAILED", isPreviewPage: false, orderStatus: "PAID" });
    await regeneratePage("s1", 5);
    expect(prismaMock.pageVersion.create).toHaveBeenCalledTimes(1);
  });
});
