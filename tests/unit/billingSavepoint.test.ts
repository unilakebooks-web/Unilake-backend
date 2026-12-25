// A billing step runs in a savepoint, so an error in it never stops the payment being recorded.
import { describe, it, expect, vi, beforeEach } from "vitest";

const log = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn() }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: log.warn, error: log.error, debug: vi.fn() },
}));

import {
  BILLING_STEP_FAILED_EVENT,
  BILLING_STEP_RETRY_EVENT,
  isTransientDatabaseError,
  runBillingStepInTx,
} from "../../src/services/billing/billingSavepoint.js";

const statements: string[] = [];
const tx = {
  $executeRaw: vi.fn(async (strings: TemplateStringsArray) => {
    statements.push(strings.join("").trim());
    return 0;
  }),
};

beforeEach(() => {
  statements.length = 0;
  log.error.mockClear();
  log.warn.mockClear();
  tx.$executeRaw.mockClear();
});

describe("runBillingStepInTx", () => {
  it("returns what the step returns and releases the savepoint", async () => {
    const out = await runBillingStepInTx(tx as never, {}, async () => 42);
    expect(out).toBe(42);
    expect(statements).toEqual([
      "SAVEPOINT billing_document",
      "RELEASE SAVEPOINT billing_document",
    ]);
    expect(log.error).not.toHaveBeenCalled();
  });

  it("undoes only the step, logs it under a stable name and returns null on any error", async () => {
    const out = await runBillingStepInTx(
      tx as never,
      { orderId: "o1" },
      async () => {
        throw new Error("unique key violated");
      }
    );
    expect(out).toBeNull();
    expect(statements).toEqual([
      "SAVEPOINT billing_document",
      "ROLLBACK TO SAVEPOINT billing_document",
    ]);
    expect(BILLING_STEP_FAILED_EVENT).toBe(
      "billing_document_failed_payment_kept"
    );
    expect(log.error.mock.calls[0]![0]).toMatchObject({
      event: "billing_document_failed_payment_kept",
      orderId: "o1",
    });
  });
});

/** An error shaped as a database error comes out of Prisma with the Neon adapter. */
const databaseError = (code: string, message = "database said no") =>
  Object.assign(new Error(message), {
    name: "PrismaClientKnownRequestError",
    code: "P2010",
    meta: { code },
  });

describe("runBillingStepInTx and the errors of the database itself", () => {
  it.each([
    ["a serialization failure", "40001"],
    ["a deadlock", "40P01"],
    ["a lock timeout", "55P03"],
    ["a statement timeout", "57014"],
    ["a lost connection", "08006"],
    ["the database shutting down by an administrator", "57P01"],
    ["a crash shutdown", "57P02"],
    ["a database not yet accepting connections", "57P03"],
    ["too many connections", "53300"],
    ["out of memory", "53200"],
  ])("throws %s so the payment is tried again, and swallows nothing", async (_name, code) => {
    const failure = databaseError(code);
    await expect(
      runBillingStepInTx(tx as never, { orderId: "o1" }, async () => {
        throw failure;
      })
    ).rejects.toBe(failure);
    // The whole transaction is going to be undone: there is no point in rolling back to the savepoint.
    expect(statements).toEqual(["SAVEPOINT billing_document"]);
    expect(log.warn.mock.calls[0]![0]).toMatchObject({
      event: BILLING_STEP_RETRY_EVENT,
      orderId: "o1",
      errorCode: expect.stringContaining(code),
    });
    expect(log.error).not.toHaveBeenCalled();
  });

  it("knows the same errors by the names Prisma and its adapters give them", () => {
    expect(isTransientDatabaseError({ code: "P2034" })).toBe(true);
    expect(
      isTransientDatabaseError({
        code: "P2010",
        meta: { driverAdapterError: { cause: { kind: "TransactionWriteConflict" } } },
      })
    ).toBe(true);
    expect(
      isTransientDatabaseError({
        meta: { driverAdapterError: { cause: { originalCode: "40P01" } } },
      })
    ).toBe(true);
    expect(isTransientDatabaseError(new Error("deadlock detected"))).toBe(true);
    // Logic and data errors are not.
    expect(isTransientDatabaseError(databaseError("23505"))).toBe(false);
    expect(isTransientDatabaseError({ code: "P2002" })).toBe(false);
    expect(isTransientDatabaseError(new RangeError("needs a tie"))).toBe(false);
    expect(isTransientDatabaseError("text")).toBe(false);
  });

  it("logs the original error before it rolls back to the savepoint", async () => {
    const order: string[] = [];
    log.error.mockImplementationOnce(() => order.push("log"));
    tx.$executeRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      order.push(strings.join("").trim());
      return 0;
    });
    await runBillingStepInTx(tx as never, {}, async () => {
      throw databaseError("23505");
    });
    expect(order).toEqual([
      "SAVEPOINT billing_document",
      "log",
      "ROLLBACK TO SAVEPOINT billing_document",
    ]);
  });

  it("throws the original error, not the rollback's, when the rollback fails too", async () => {
    const original = databaseError("23505");
    tx.$executeRaw
      .mockResolvedValueOnce(0)
      .mockRejectedValueOnce(new Error("connection is gone"));
    await expect(
      runBillingStepInTx(tx as never, { orderId: "o1" }, async () => {
        throw original;
      })
    ).rejects.toBe(original);
    // It was logged first.
    expect(log.error.mock.calls[0]![0]).toMatchObject({
      event: BILLING_STEP_FAILED_EVENT,
      orderId: "o1",
    });
  });

  it("logs no customer data: a database error's message is left out, only its type and codes are kept", async () => {
    await runBillingStepInTx(tx as never, { orderId: "o1" }, async () => {
      throw databaseError(
        "23505",
        'Invalid `prisma.billingDocument.create()` invocation: customerName: "Asha Rao", contact: "9876543210"'
      );
    });
    const logged = JSON.stringify(log.error.mock.calls[0]![0]);
    expect(logged).not.toContain("Asha");
    expect(logged).not.toContain("9876543210");
    expect(log.error.mock.calls[0]![0]).toMatchObject({
      errorName: "PrismaClientKnownRequestError",
      errorCode: "P2010,23505",
    });
  });

  it("logs which model and fields a swallowed error named, and its stack, and none of the values", async () => {
    const failure = Object.assign(
      new Error('Unique constraint failed on the fields: (`serial`) for "Asha Rao"'),
      {
        name: "PrismaClientKnownRequestError",
        code: "P2002",
        meta: { modelName: "BillingDocument", target: ["docType", "orderId"] },
      }
    );
    await runBillingStepInTx(tx as never, { orderId: "o1" }, async () => {
      throw failure;
    });
    const logged = log.error.mock.calls[0]![0];
    expect(logged).toMatchObject({
      errorCode: "P2002",
      errorModel: "BillingDocument",
      errorFields: "docType,orderId",
    });
    // The frames of the stack are kept, the first line (which repeats the message) is not.
    expect(logged.errorStack).toContain("billingSavepoint.test");
    expect(logged.errorStack).not.toContain("PrismaClientKnownRequestError");
    expect(JSON.stringify(logged)).not.toContain("Asha");
  });

  it("names the table and column an adapter error carries", async () => {
    await runBillingStepInTx(tx as never, {}, async () => {
      throw Object.assign(new Error("x"), {
        name: "PrismaClientKnownRequestError",
        code: "P2010",
        meta: {
          driverAdapterError: {
            cause: { kind: "UniqueConstraintViolation", constraint: { fields: ["`serial`"] }, table: "billing_documents" },
          },
        },
      });
    });
    expect(log.error.mock.calls[0]![0]).toMatchObject({
      errorModel: "billing_documents",
      errorFields: "`serial`",
    });
  });

  it("keeps a short message of an error of our own, one line only", async () => {
    await runBillingStepInTx(tx as never, {}, async () => {
      throw new RangeError("A billing document needs something to be tied to\nmore");
    });
    expect(log.error.mock.calls[0]![0].errorMessage).toBe(
      "A billing document needs something to be tied to"
    );
  });
});
