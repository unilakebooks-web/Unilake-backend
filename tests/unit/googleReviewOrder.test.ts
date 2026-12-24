// The admin's order of the Google reviews and the books a review is picked for, with the
// database mocked: the order every list uses, saving a new order, refusing a stale list,
// choosing books on a save, and the request rules.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  googleReview: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    count: vi.fn(),
    update: vi.fn(),
    create: vi.fn(),
  },
  comic: { count: vi.fn() },
  $transaction: vi.fn(),
}));

// Self-contained: no env file, and nothing that connects anywhere when imported.
vi.mock("../../src/config/env.js", () => ({
  config: { r2: { publicUrlBase: "https://media.test" } },
}));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/lib/r2.js", () => ({
  getSignedUploadUrl: vi.fn(),
  getPublicUrl: vi.fn((key: string) => `https://media.test/${key}`),
  deleteFile: vi.fn(),
}));
vi.mock("../../src/services/imageUpload.service.js", () => ({
  optimiseNewUpload: vi.fn().mockResolvedValue(null),
  saveOptimised: vi.fn((_image: unknown, write: Promise<unknown>) => write),
}));

import {
  createGoogleReview,
  getActiveGoogleReviews,
  getActiveGoogleReviewsForComic,
  getAllGoogleReviews,
  reorderGoogleReviews,
  updateGoogleReview,
} from "../../src/services/googleReview.service.js";
import {
  createGoogleReviewSchema,
  reorderGoogleReviewsSchema,
  updateGoogleReviewSchema,
} from "../../src/validators/googleReview.schema.js";
import { ConflictError, ValidationError } from "../../src/utils/errors.js";

const ORDER = [{ sortOrder: "asc" }, { createdAt: "desc" }];
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const BOOK = "00000000-0000-4000-8000-0000000000c1";

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.googleReview.findMany.mockResolvedValue([
    { id: A, comics: [{ comicId: BOOK }] },
    { id: B, comics: [] },
  ]);
  prismaMock.googleReview.count.mockResolvedValue(2);
  prismaMock.googleReview.update.mockImplementation((args) => args);
  prismaMock.googleReview.create.mockImplementation((args) => args);
  prismaMock.$transaction.mockResolvedValue([]);
  prismaMock.comic.count.mockResolvedValue(1);
});

describe("the order of the review lists", () => {
  it("is the admin's order, newest first among equals, on every list", async () => {
    await getAllGoogleReviews();
    await getActiveGoogleReviews();
    await getActiveGoogleReviewsForComic(BOOK);
    const calls = prismaMock.googleReview.findMany.mock.calls;
    expect(calls[0]![0].orderBy).toEqual(ORDER);
    expect(calls[1]![0]).toEqual({ where: { isActive: true }, orderBy: ORDER });
    expect(calls[2]![0]).toEqual({
      where: { isActive: true, comics: { some: { comicId: BOOK } } },
      orderBy: ORDER,
    });
  });

  it("gives the admin list the ids of the books each review is picked for", async () => {
    const list = await getAllGoogleReviews();
    expect(list.map((r) => r.comicIds)).toEqual([[BOOK], []]);
    expect(list[0]).not.toHaveProperty("comics");
  });
});

describe("saving a new order", () => {
  it("numbers the reviews by position in one transaction", async () => {
    await reorderGoogleReviews([B, A]);
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(prismaMock.googleReview.update.mock.calls).toEqual([
      [{ where: { id: B }, data: { sortOrder: 0 } }],
      [{ where: { id: A }, data: { sortOrder: 1 } }],
    ]);
  });

  it("refuses a list that misses a review and writes nothing", async () => {
    prismaMock.googleReview.count.mockResolvedValue(3);
    await expect(reorderGoogleReviews([B, A])).rejects.toBeInstanceOf(ConflictError);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it("refuses a list naming a review that is gone", async () => {
    prismaMock.googleReview.findMany.mockResolvedValue([{ id: A }]);
    await expect(reorderGoogleReviews([B, A])).rejects.toBeInstanceOf(ConflictError);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it("answers a conflict when a review is deleted during the save", async () => {
    prismaMock.$transaction.mockRejectedValue(
      Object.assign(new Error("gone"), { code: "P2025" })
    );
    await expect(reorderGoogleReviews([B, A])).rejects.toBeInstanceOf(ConflictError);
  });

  it("passes any other database error on", async () => {
    const failure = new Error("down");
    prismaMock.$transaction.mockRejectedValue(failure);
    await expect(reorderGoogleReviews([B, A])).rejects.toBe(failure);
  });
});

describe("choosing the books of a review", () => {
  const base = {
    customerName: "A parent",
    rating: 5,
    reviewText: "Lovely",
    imageKey: "google-reviews/x.png",
  };

  it("saves the chosen books with a new review", async () => {
    await createGoogleReview({ ...base, comicIds: [BOOK] });
    expect(prismaMock.googleReview.create.mock.calls[0]![0].data.comics).toEqual({
      create: [{ comicId: BOOK }],
    });
  });

  it("saves a new review without books when none are chosen", async () => {
    await createGoogleReview(base);
    expect(prismaMock.googleReview.create.mock.calls[0]![0].data).not.toHaveProperty("comics");
  });

  it("refuses a book that does not exist and writes nothing", async () => {
    prismaMock.comic.count.mockResolvedValue(0);
    await expect(createGoogleReview({ ...base, comicIds: [BOOK] })).rejects.toBeInstanceOf(
      ValidationError
    );
    expect(prismaMock.googleReview.create).not.toHaveBeenCalled();
  });

  it("replaces the books on an edit, and leaves them alone when the field is omitted", async () => {
    prismaMock.googleReview.findUnique.mockResolvedValue({ id: A, imageUrl: "https://media.test/old.png" });
    await updateGoogleReview(A, { comicIds: [BOOK] });
    await updateGoogleReview(A, { customerName: "New name" });
    const [withBooks, without] = prismaMock.googleReview.update.mock.calls;
    expect(withBooks![0].data.comics).toEqual({ deleteMany: {}, create: [{ comicId: BOOK }] });
    expect(without![0].data).not.toHaveProperty("comics");
  });

  it("clears the books when an empty list is sent", async () => {
    prismaMock.googleReview.findUnique.mockResolvedValue({ id: A, imageUrl: "https://media.test/old.png" });
    await updateGoogleReview(A, { comicIds: [] });
    expect(prismaMock.googleReview.update.mock.calls[0]![0].data.comics).toEqual({
      deleteMany: {},
      create: [],
    });
  });
});

describe("the request rules", () => {
  const okOrder = (orderedIds: unknown) =>
    reorderGoogleReviewsSchema.safeParse({ orderedIds }).success;

  it("a new order needs a non-empty list of different ids", () => {
    expect(okOrder([A, B])).toBe(true);
    expect(okOrder([])).toBe(false);
    expect(okOrder([A, A])).toBe(false);
    expect(okOrder(["nope"])).toBe(false);
    expect(okOrder(undefined)).toBe(false);
  });

  it("the books are a list of different ids, on create and on edit", () => {
    const review = { customerName: "P", rating: 4, reviewText: "t", imageKey: "k" };
    expect(createGoogleReviewSchema.safeParse({ ...review, comicIds: [BOOK] }).success).toBe(true);
    expect(createGoogleReviewSchema.safeParse({ ...review, comicIds: [BOOK, BOOK] }).success).toBe(false);
    expect(createGoogleReviewSchema.safeParse({ ...review, comicIds: ["nope"] }).success).toBe(false);
    expect(updateGoogleReviewSchema.safeParse({ comicIds: [] }).success).toBe(true);
    expect(updateGoogleReviewSchema.safeParse({}).success).toBe(false);
  });
});

describe("the migration", () => {
  it("only adds: a column with a default and a new table, so nothing existing changes", () => {
    const sql = readFileSync(
      join(
        process.cwd(),
        "prisma/migrations/20261224160000_google_review_order_and_book_picks/migration.sql"
      ),
      "utf8"
    );
    expect(sql).toContain('ADD COLUMN     "sortOrder" INTEGER NOT NULL DEFAULT 0');
    expect(sql).toContain('CREATE TABLE "google_review_comics"');
    expect(sql).not.toMatch(/DROP |UPDATE "|DELETE FROM/);
  });
});
