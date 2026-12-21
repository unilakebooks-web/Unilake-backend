// The limit on how many page jobs may be in the CPU heavy picture work at once.
import { describe, expect, it } from "vitest";
import { createConcurrencyLimit } from "../../src/utils/concurrencyLimit.js";

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("createConcurrencyLimit", () => {
  it("never runs more than the limit at once, and runs everything", async () => {
    const run = createConcurrencyLimit(2);
    let active = 0;
    let peak = 0;
    const results = await Promise.all(
      Array.from({ length: 7 }, (_, i) =>
        run(async () => {
          active++;
          peak = Math.max(peak, active);
          await tick();
          await tick();
          active--;
          return i;
        })
      )
    );
    expect(results).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(peak).toBe(2);
  });

  it("lets the waiting callers in, in the order they asked", async () => {
    const run = createConcurrencyLimit(1);
    const started: number[] = [];
    await Promise.all(
      [0, 1, 2, 3].map((i) =>
        run(async () => {
          started.push(i);
          await tick();
        })
      )
    );
    expect(started).toEqual([0, 1, 2, 3]);
  });

  it("frees the place when a task throws, and passes the error on", async () => {
    const run = createConcurrencyLimit(1);
    await expect(run(async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await expect(run(async () => "next")).resolves.toBe("next");
  });

  it("starts the next task only after the one before has finished", async () => {
    const run = createConcurrencyLimit(1);
    let firstDone = false;
    let release!: () => void;
    const first = run(
      () =>
        new Promise<void>((resolve) => {
          release = () => {
            firstDone = true;
            resolve();
          };
        })
    );
    const second = run(async () => firstDone);
    await tick();
    release();
    await first;
    expect(await second).toBe(true);
  });
});
