// The session read that the customer's screen polls every few seconds. Two things are held here:
// the answer for each state of a book is exactly what it was when the read used about ten queries
// (tests/fixtures/sessionPoll.golden.json, taken from that code on the same fixed books), and the
// read stays at a few queries, because every query takes a database connection that the rest of
// the site shares. They run against the Neon TEST branch only: the setup import below refuses any
// other database.
import "../setup/env.js";
import { readFileSync } from "node:fs";
import { Pool } from "@neondatabase/serverless";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma.js";
import { getOrderSessionId } from "../../src/services/session.service.js";
import {
  redactSessionDetails,
  type SessionViewer,
} from "../../src/utils/sessionViewer.js";
import {
  POLL_IDS,
  makePollSeed,
  removePollSeed,
} from "../fixtures/sessionPollSeed.js";

const golden = JSON.parse(
  readFileSync(new URL("../fixtures/sessionPoll.golden.json", import.meta.url), "utf8")
) as Record<string, { raw: unknown; redacted: Record<string, unknown> }>;

const viewers: Record<string, SessionViewer> = {
  anon: { userId: null, isStaff: false },
  owner: { userId: POLL_IDS.userOwner, isStaff: false },
  staff: { userId: "someone-else", isStaff: true },
};

// The most queries a read of each book may take. Every one is a database connection.
const MOST_QUERIES: Record<string, number> = {
  generatingPreview: 2,
  previewReady: 2,
  generatingPaid: 1,
  paidReady: 1,
  boughtPreview: 2,
  anonymous: 1,
  cancelled: 4,
  expired: 2,
  extraRefund: 3,
  deletedFiles: 2,
  awaitingPayment: 2,
  missing: 1,
};

const books = Object.entries(POLL_IDS).filter(([name]) => name in MOST_QUERIES);

/** Counts the queries sent while `run` is awaited (each one takes a pooled connection). */
async function countQueries<T>(run: () => Promise<T>) {
  const original = Pool.prototype.query;
  let count = 0;
  Pool.prototype.query = function (this: unknown, ...args: unknown[]) {
    count += 1;
    return (original as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof Pool.prototype.query;
  try {
    return { result: await run(), count };
  } finally {
    Pool.prototype.query = original;
  }
}

beforeAll(async () => {
  await makePollSeed();
});

afterAll(async () => {
  await removePollSeed();
  await prisma.$disconnect();
});

describe("getOrderSessionId", () => {
  it("has a stored answer for every book of the seed", () => {
    expect(Object.keys(golden).sort()).toEqual(
      books.map(([name]) => name).sort()
    );
  });

  for (const [name, sessionId] of books) {
    it(`answers ${name} exactly as before, for every kind of viewer, in few queries`, async () => {
      const { result, count } = await countQueries(async () => {
        try {
          return await getOrderSessionId(sessionId);
        } catch (err) {
          return { error: (err as Error).message };
        }
      });
      const expected = golden[name]!;
      // The photo change fields were added after the answers above were taken. They only add to the
      // answer, so they are left out here and everything that was in the answer must still match.
      const asJson = (value: unknown) => {
        const copy = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
        delete copy.photoChanges;
        if (Array.isArray(copy.pages)) {
          for (const page of copy.pages as Record<string, unknown>[]) delete page.earlierPhotoVariants;
        }
        return copy;
      };

      expect(asJson(result)).toEqual(expected.raw);
      if (!("error" in (result as object))) {
        for (const [who, viewer] of Object.entries(viewers)) {
          expect(
            asJson(redactSessionDetails(result as { userId: string | null }, viewer))
          ).toEqual(expected.redacted[who]);
        }
      }
      expect(count).toBeLessThanOrEqual(MOST_QUERIES[name]!);
    });
  }
});

describe("the client's default for reads that include a relation", () => {
  it("stays one query per relation unless a read asks for a join", async () => {
    const id = POLL_IDS.generatingPaid;
    const plain = await countQueries(() =>
      prisma.orderSession.findUnique({
        where: { id },
        include: { pageVersions: true, order: true },
      })
    );
    expect(plain.count).toBe(3);
    const joined = await countQueries(() =>
      prisma.orderSession.findUnique({
        where: { id },
        relationLoadStrategy: "join",
        include: { pageVersions: true, order: true },
      })
    );
    expect(joined.count).toBe(1);
  });

  it("still works inside an interactive and a batch transaction", async () => {
    const id = POLL_IDS.generatingPaid;
    const inTx = await prisma.$transaction(async (tx) => {
      const session = await tx.orderSession.findUnique({
        where: { id },
        include: { order: true, pageVersions: true },
      });
      return { versions: session?.pageVersions.length, order: !!session?.order };
    });
    expect(inTx).toEqual({ versions: 6, order: true });
    const [batch, count] = await prisma.$transaction([
      prisma.orderSession.findUnique({ where: { id }, include: { order: true } }),
      prisma.pageVersion.count({ where: { orderSessionId: id } }),
    ]);
    expect(!!batch?.order).toBe(true);
    expect(count).toBe(6);
  });
});
