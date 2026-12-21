// The shutdown that runs on SIGTERM: every step runs in order, a stuck step cannot hold up the
// rest, and the process always ends (cleanly when it can, by the hard limit when it cannot).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { runGracefulShutdown } from "../../src/lib/gracefulShutdown.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("runGracefulShutdown", () => {
  it("runs the steps in order and exits with 0", async () => {
    const order: string[] = [];
    const exit = vi.fn();
    await runGracefulShutdown(
      "SIGTERM",
      [
        { name: "a", limitMs: 1000, run: async () => void order.push("a") },
        { name: "b", limitMs: 1000, run: () => void order.push("b") },
      ],
      8000,
      exit
    );
    expect(order).toEqual(["a", "b"]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("moves on from a step that does not finish, after its own limit", async () => {
    const order: string[] = [];
    const exit = vi.fn();
    const done = runGracefulShutdown(
      "SIGTERM",
      [
        { name: "stuck", limitMs: 6000, run: () => new Promise(() => {}) },
        { name: "after", limitMs: 1000, run: () => void order.push("after") },
      ],
      8000,
      exit
    );
    await vi.advanceTimersByTimeAsync(5999);
    expect(order).toEqual([]);
    await vi.advanceTimersByTimeAsync(2);
    await done;
    expect(order).toEqual(["after"]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("goes on after a step that throws", async () => {
    const order: string[] = [];
    const exit = vi.fn();
    await runGracefulShutdown(
      "SIGTERM",
      [
        { name: "bad", limitMs: 1000, run: () => Promise.reject(new Error("boom")) },
        { name: "after", limitMs: 1000, run: () => void order.push("after") },
      ],
      8000,
      exit
    );
    expect(order).toEqual(["after"]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("holds the next step until a draining step is done, within its limit", async () => {
    const order: string[] = [];
    const exit = vi.fn();
    let drained!: () => void;
    const done = runGracefulShutdown(
      "SIGTERM",
      [
        { name: "http server", limitMs: 3000, run: () => new Promise<void>((r) => (drained = r)) },
        { name: "redis", limitMs: 1000, run: () => void order.push("redis") },
      ],
      8000,
      exit
    );
    await vi.advanceTimersByTimeAsync(2500);
    expect(order).toEqual([]);
    drained();
    await done;
    expect(order).toEqual(["redis"]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("ends the process with 1 when the steps together pass the hard limit", async () => {
    const exit = vi.fn();
    void runGracefulShutdown(
      "SIGTERM",
      [
        { name: "slow1", limitMs: 5000, run: () => new Promise(() => {}) },
        { name: "slow2", limitMs: 5000, run: () => new Promise(() => {}) },
      ],
      8000,
      exit
    );
    await vi.advanceTimersByTimeAsync(7999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(exit).toHaveBeenCalledWith(1);
  });
});
