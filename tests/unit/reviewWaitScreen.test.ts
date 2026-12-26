// The admin's choice of which customer videos and Google reviews may show on the wait screen of a free preview,
// with the database mocked: the value is set (never flipped), a missing review is a 404, the request takes a real
// boolean only, and the migration only adds the columns, switched on, so nothing changes until an admin turns one off.
import "../setup/env.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMock = vi.hoisted(() => ({
  customerReview: { update: vi.fn() },
  googleReview: { update: vi.fn() },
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

import { setCustomerReviewWaitScreen } from "../../src/services/customerReview.service.js";
import { setGoogleReviewWaitScreen } from "../../src/services/googleReview.service.js";
import { setCustomerReviewWaitScreenSchema } from "../../src/validators/customerReview.schema.js";
import { setGoogleReviewWaitScreenSchema } from "../../src/validators/googleReview.schema.js";
import { NotFoundError } from "../../src/utils/errors.js";

const ID = "00000000-0000-4000-8000-00000000000a";

const cases = [
  {
    name: "customer video",
    model: prismaMock.customerReview,
    set: setCustomerReviewWaitScreen,
  },
  {
    name: "Google review",
    model: prismaMock.googleReview,
    set: setGoogleReviewWaitScreen,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  for (const { model } of cases) {
    model.update.mockImplementation(({ where, data }) =>
      Promise.resolve({ id: where.id, ...data })
    );
  }
});

describe.each(cases)(
  "setting the wait screen choice of a $name",
  ({ model, set }) => {
    it("writes the value it is given, off and on", async () => {
      await expect(set(ID, false)).resolves.toEqual({
        id: ID,
        showOnWaitScreen: false,
      });
      await expect(set(ID, true)).resolves.toEqual({
        id: ID,
        showOnWaitScreen: true,
      });
      expect(model.update.mock.calls).toEqual([
        [{ where: { id: ID }, data: { showOnWaitScreen: false } }],
        [{ where: { id: ID }, data: { showOnWaitScreen: true } }],
      ]);
    });

    it("gives the same answer when the same request comes twice", async () => {
      await set(ID, false);
      await set(ID, false);
      expect(model.update.mock.calls.map(([args]) => args.data)).toEqual([
        { showOnWaitScreen: false },
        { showOnWaitScreen: false },
      ]);
    });

    it("answers not found for a review that is not there", async () => {
      model.update.mockRejectedValue(
        Object.assign(new Error("gone"), { code: "P2025" })
      );
      await expect(set(ID, false)).rejects.toBeInstanceOf(NotFoundError);
    });

    it("passes any other database error on", async () => {
      const failure = new Error("down");
      model.update.mockRejectedValue(failure);
      await expect(set(ID, false)).rejects.toBe(failure);
    });
  }
);

describe.each([
  { name: "customer video", schema: setCustomerReviewWaitScreenSchema },
  { name: "Google review", schema: setGoogleReviewWaitScreenSchema },
])("the $name wait screen request", ({ schema }) => {
  const ok = (body: unknown) => schema.safeParse(body).success;

  it("takes true or false only", () => {
    expect(ok({ showOnWaitScreen: true })).toBe(true);
    expect(ok({ showOnWaitScreen: false })).toBe(true);
    expect(ok({ showOnWaitScreen: "false" })).toBe(false);
    expect(ok({ showOnWaitScreen: 0 })).toBe(false);
    expect(ok({})).toBe(false);
  });
});

describe("the migration", () => {
  it("only adds the two columns, on for every existing review", () => {
    const sql = readFileSync(
      join(
        process.cwd(),
        "prisma/migrations/20261226150000_add_wait_screen_review_choice/migration.sql"
      ),
      "utf8"
    );
    expect(sql).toContain(
      'ALTER TABLE "customer_reviews" ADD COLUMN     "showOnWaitScreen" BOOLEAN NOT NULL DEFAULT true;'
    );
    expect(sql).toContain(
      'ALTER TABLE "google_reviews" ADD COLUMN     "showOnWaitScreen" BOOLEAN NOT NULL DEFAULT true;'
    );
    expect(sql).not.toMatch(/DROP|UPDATE|DELETE/);
  });
});
