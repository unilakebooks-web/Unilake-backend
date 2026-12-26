// The drain request: page jobs run inside POST /api/internal/generation/drain, which stays open (so the host keeps
// the instance's CPU on) until no job is left to take, or the intake limit is reached; it then finishes the jobs it
// holds and answers. The worker and the queue are replaced by fakes; the drain's own logic is real.
import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  queued: 0,
  delayed: 0,
  jobMs: 20,
  failNext: 0,
  countsFail: false,
  workersMade: 0,
  closeCalls: 0,
  closeHangs: false,
  started: 0,
  finished: 0,
}));
vi.mock("../../src/config/env.js", () => ({ config: { nodeEnv: "test" } }));
vi.mock("../../src/jobs/queues.js", () => ({
  sdGenerationQueue: {
    getJobCounts: async () => {
      if (fake.countsFail) throw new Error("redis down");
      return { waiting: 0, prioritized: fake.queued, delayed: fake.delayed };
    },
  },
}));
vi.mock("../../src/jobs/workers/generationWorker.js", () => {
  const sleep = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));
  return {
    // Takes queued jobs two at a time until closed; close waits for the running ones, like BullMQ's.
    createGenerationWorker: (
      _autorun: boolean,
      around: (run: () => Promise<void>) => Promise<void>
    ) => {
      fake.workersMade++;
      let closing = false;
      let runDone: Promise<void> = Promise.resolve();
      const active = new Set<Promise<void>>();
      return {
        name: "sd-generation",
        on: () => undefined,
        run: () => {
          runDone = (async () => {
            while (!closing) {
              if (fake.queued > 0 && active.size < 2) {
                fake.queued--;
                fake.started++;
                const job: Promise<void> = around(async () => {
                  await sleep(fake.jobMs);
                  if (fake.failNext > 0) {
                    fake.failNext--;
                    throw new Error("boom");
                  }
                })
                  .catch(() => undefined)
                  .finally(() => {
                    fake.finished++;
                    active.delete(job);
                  });
                active.add(job);
              } else {
                await sleep(2);
              }
            }
            await Promise.all(active);
          })();
          return runDone;
        },
        close: async () => {
          fake.closeCalls++;
          closing = true;
          // Redis unreachable: the close never ends.
          if (fake.closeHangs) await new Promise(() => {});
          await runDone;
        },
      };
    },
  };
});

import {
  closeGenerationDrain,
  runGenerationDrain,
} from "../../src/jobs/workers/generationDrain.js";
import { isGenerationDrainOnly } from "../../src/config/generation.js";

const quick = { settleMs: 60, checkMs: 10 };

beforeEach(() => {
  Object.assign(fake, {
    queued: 0,
    delayed: 0,
    jobMs: 20,
    failNext: 0,
    countsFail: false,
    workersMade: 0,
    closeCalls: 0,
    closeHangs: false,
    started: 0,
    finished: 0,
  });
});

describe("generation drain", () => {
  it("runs every queued job, waits out the settle time with nothing left, then closes and answers", async () => {
    fake.queued = 7;
    const result = await runGenerationDrain(quick);
    expect(result).toMatchObject({
      completed: 7,
      failed: 0,
      stoppedBy: "settled",
    });
    expect(fake.queued).toBe(0);
    expect(fake.closeCalls).toBe(1);
    expect(result.ms).toBeGreaterThanOrEqual(quick.settleMs);
  });

  it("counts attempts that threw separately (the queue retries them)", async () => {
    fake.queued = 3;
    fake.failNext = 1;
    const result = await runGenerationDrain(quick);
    expect(result).toMatchObject({ completed: 2, failed: 1 });
  });

  it("keeps going while a retry is waiting its turn", async () => {
    fake.delayed = 1;
    setTimeout(() => {
      fake.delayed = 0;
      fake.queued = 1;
    }, 150);
    const result = await runGenerationDrain(quick);
    expect(result.completed).toBe(1);
    expect(result.ms).toBeGreaterThanOrEqual(150 + quick.settleMs);
  });

  it("stops taking jobs at the intake limit and still finishes the ones it holds", async () => {
    fake.queued = 1000;
    fake.jobMs = 40;
    const result = await runGenerationDrain({ ...quick, intakeMs: 100 });
    expect(result.stoppedBy).toBe("limit");
    expect(fake.queued).toBeGreaterThan(0);
    expect(fake.finished).toBe(fake.started);
    expect(result.completed).toBe(fake.started);
  });

  it("a second drain while one runs joins it instead of opening another worker", async () => {
    fake.queued = 4;
    const [a, b] = await Promise.all([
      runGenerationDrain(quick),
      runGenerationDrain(quick),
    ]);
    expect(a).toBe(b);
    expect(fake.workersMade).toBe(1);
  });

  it("a request after the drain stopped taking jobs starts a new drain, which takes them", async () => {
    fake.queued = 1;
    fake.jobMs = 400;
    // Stops taking at its limit while its job still runs, so it is closing when the next request arrives.
    const first = runGenerationDrain({ ...quick, intakeMs: 100 });
    await vi.waitFor(() => expect(fake.closeCalls).toBe(1), {
      timeout: 2000,
      interval: 5,
    });
    expect(fake.finished).toBe(0);
    fake.jobMs = 20;
    fake.queued = 2;
    const second = runGenerationDrain(quick);
    expect(second).not.toBe(first);
    expect(fake.workersMade).toBe(2);
    const [a, b] = await Promise.all([first, second]);
    expect(a.completed).toBe(1);
    expect(b.completed).toBe(2);
  });

  it("answers even when the worker never closes (Redis unreachable), and a later drain can start", async () => {
    fake.queued = 1;
    fake.closeHangs = true;
    const result = await runGenerationDrain({ ...quick, closeLimitMs: 100 });
    expect(result).toMatchObject({ stoppedBy: "settled", closeTimedOut: true });
    fake.closeHangs = false;
    fake.queued = 1;
    const next = await runGenerationDrain(quick);
    expect(next.completed).toBe(1);
    expect(fake.workersMade).toBe(2);
  });

  it("winds down when the queue cannot be read, instead of holding the request open", async () => {
    fake.countsFail = true;
    const result = await runGenerationDrain(quick);
    expect(result.stoppedBy).toBe("settled");
  });

  // Last: the shutdown state stays for the rest of this file.
  it("on server shutdown stops the running drain, which finishes its jobs; no new drain starts", async () => {
    fake.queued = 1000;
    const running = runGenerationDrain(quick);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await closeGenerationDrain();
    const result = await running;
    expect(result.stoppedBy).toBe("shutdown");
    expect(fake.finished).toBe(fake.started);
    expect(await runGenerationDrain(quick)).toMatchObject({
      completed: 0,
      stoppedBy: "shutdown",
    });
  });
});

describe("drain mode switch", () => {
  it("on and off decide; empty means on only in production with the sweep secret set", () => {
    expect(isGenerationDrainOnly("on", "development", "")).toBe(true);
    expect(
      isGenerationDrainOnly("off", "production", "secret-secret-secret")
    ).toBe(false);
    expect(
      isGenerationDrainOnly(undefined, "production", "secret-secret-secret")
    ).toBe(true);
    expect(isGenerationDrainOnly("", "production", "")).toBe(false);
    expect(
      isGenerationDrainOnly(undefined, "development", "secret-secret-secret")
    ).toBe(false);
  });
});
