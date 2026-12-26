// Every page job is queued through addPageJobs, and addPageJobs asks for a drain once the jobs are in. The source
// check keeps it that way: a new place that adds to the page queue directly would never get its jobs drained.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  order: [] as string[],
  addBulk: vi.fn(),
  requestGenerationDrain: vi.fn(),
}));
vi.mock("../../src/services/couponCheckout.service.js", () => ({}));
vi.mock("../../src/config/env.js", () => ({ config: {} }));
vi.mock("../../src/lib/redis.js", () => ({ redisClient: {} }));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: {} }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/lib/r2.js", () => ({}));
vi.mock("../../src/services/notification.service.js", () => ({}));
vi.mock("../../src/jobs/queues.js", () => ({
  sdGenerationQueue: { addBulk: mocks.addBulk },
}));
vi.mock("../../src/jobs/generationDrainTrigger.js", () => ({
  requestGenerationDrain: mocks.requestGenerationDrain,
}));

import { addPageJobs } from "../../src/services/session.service.js";

beforeEach(() => {
  mocks.order.length = 0;
  mocks.addBulk.mockReset().mockImplementation(async () => {
    mocks.order.push("added");
    return [];
  });
  mocks.requestGenerationDrain.mockReset().mockImplementation(() => {
    mocks.order.push("drain");
  });
});

describe("addPageJobs and the drain", () => {
  it("asks for a drain after the jobs are in the queue", async () => {
    await addPageJobs([{ pageVersionId: "pv1", pageNumber: 1 }]);
    expect(mocks.order).toEqual(["added", "drain"]);
  });

  it("returns only once the drain request has been sent out", async () => {
    let sent: () => void = () => undefined;
    mocks.requestGenerationDrain.mockImplementation(
      () => new Promise<void>((resolve) => (sent = resolve))
    );
    let returned = false;
    const done = addPageJobs([{ pageVersionId: "pv1", pageNumber: 1 }]).then(
      () => {
        returned = true;
      }
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(returned).toBe(false);
    sent();
    await done;
    expect(returned).toBe(true);
  });

  it("asks for nothing when there is nothing to queue", async () => {
    await addPageJobs([]);
    expect(mocks.addBulk).not.toHaveBeenCalled();
    expect(mocks.requestGenerationDrain).not.toHaveBeenCalled();
  });

  it("asks for nothing when the jobs could not be queued (the caller sees the error)", async () => {
    mocks.addBulk.mockRejectedValue(new Error("redis down"));
    await expect(
      addPageJobs([{ pageVersionId: "pv1", pageNumber: 1 }])
    ).rejects.toThrow("redis down");
    expect(mocks.requestGenerationDrain).not.toHaveBeenCalled();
  });

  it("is the only place in the server that adds page jobs", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (name === "generated") continue;
        if (statSync(path).isDirectory()) walk(path);
        else if (path.endsWith(".ts")) files.push(path);
      }
    };
    walk("src");
    const adders = files.filter((file) =>
      /sdGenerationQueue\s*\.\s*add(Bulk)?\s*\(/.test(
        readFileSync(file, "utf8")
      )
    );
    // test-job.ts is a hand-run script, not part of the server.
    expect(adders.sort()).toEqual([
      "src/services/session.service.ts",
      "src/test-job.ts",
    ]);
  });
});
