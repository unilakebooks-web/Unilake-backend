// The admin's order of the customer videos, with the database mocked: the order both
// lists use, saving a new order, refusing a stale list, and the request rules.
import "../setup/env.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  customerReview: { findMany: vi.fn(), count: vi.fn(), update: vi.fn() },
  $transaction: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/lib/r2.js", () => ({
  getSignedUploadUrl: vi.fn(),
  getPublicUrl: vi.fn(),
  deleteFile: vi.fn(),
}));

import {
  getActiveCustomerReviews,
  getAllCustomerReviews,
  reorderCustomerReviews,
} from "../../src/services/customerReview.service.js";
import { reorderCustomerReviewsSchema } from "../../src/validators/customerReview.schema.js";
import { ConflictError } from "../../src/utils/errors.js";

const ORDER = [{ sortOrder: "asc" }, { createdAt: "desc" }];
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.customerReview.findMany.mockResolvedValue([{ id: A }, { id: B }]);
  prismaMock.customerReview.count.mockResolvedValue(2);
  prismaMock.customerReview.update.mockImplementation((args) => args);
  prismaMock.$transaction.mockResolvedValue([]);
});

describe("the order of the video lists", () => {
  it("is the admin's order, newest first among equals, on both lists", async () => {
    await getAllCustomerReviews();
    await getActiveCustomerReviews();
    expect(prismaMock.customerReview.findMany).toHaveBeenNthCalledWith(1, {
      orderBy: ORDER,
    });
    expect(prismaMock.customerReview.findMany).toHaveBeenNthCalledWith(2, {
      where: { isActive: true },
      orderBy: ORDER,
    });
  });
});

describe("saving a new order", () => {
  it("numbers the videos by position in one transaction", async () => {
    await reorderCustomerReviews([B, A]);
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(prismaMock.customerReview.update.mock.calls).toEqual([
      [{ where: { id: B }, data: { sortOrder: 0 } }],
      [{ where: { id: A }, data: { sortOrder: 1 } }],
    ]);
  });

  it("refuses a list that misses a video and writes nothing", async () => {
    prismaMock.customerReview.count.mockResolvedValue(3);
    await expect(reorderCustomerReviews([B, A])).rejects.toBeInstanceOf(
      ConflictError
    );
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it("refuses a list naming a video that is gone", async () => {
    prismaMock.customerReview.findMany.mockResolvedValue([{ id: A }]);
    await expect(reorderCustomerReviews([B, A])).rejects.toBeInstanceOf(
      ConflictError
    );
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it("answers a conflict when a video is deleted during the save", async () => {
    prismaMock.$transaction.mockRejectedValue(
      Object.assign(new Error("gone"), { code: "P2025" })
    );
    await expect(reorderCustomerReviews([B, A])).rejects.toBeInstanceOf(
      ConflictError
    );
  });

  it("passes any other database error on", async () => {
    const failure = new Error("down");
    prismaMock.$transaction.mockRejectedValue(failure);
    await expect(reorderCustomerReviews([B, A])).rejects.toBe(failure);
  });
});

describe("the request rules", () => {
  const ok = (orderedIds: unknown) =>
    reorderCustomerReviewsSchema.safeParse({ orderedIds }).success;

  it("needs a non-empty list of different ids", () => {
    expect(ok([A, B])).toBe(true);
    expect(ok([])).toBe(false);
    expect(ok([A, A])).toBe(false);
    expect(ok(["nope"])).toBe(false);
    expect(ok(undefined)).toBe(false);
  });
});

describe("the migration", () => {
  it("only adds the column, so existing videos stay newest first", () => {
    const sql = readFileSync(
      join(
        process.cwd(),
        "prisma/migrations/20261220120000_add_customer_review_sort_order/migration.sql"
      ),
      "utf8"
    );
    expect(sql).toContain(
      'ADD COLUMN     "sortOrder" INTEGER NOT NULL DEFAULT 0'
    );
    expect(sql).not.toMatch(/DROP|UPDATE|DELETE/);
  });
});
