// A billing step runs in a savepoint, so an error in it never stops the payment being recorded.
import { describe, it, expect, vi, beforeEach } from "vitest";

const log = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: log.error, debug: vi.fn() },
}));

import {
  BILLING_STEP_FAILED_EVENT,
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
