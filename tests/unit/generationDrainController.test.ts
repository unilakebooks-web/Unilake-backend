// POST /api/internal/generation/drain is guarded exactly like the sweeps endpoint: no secret configured means the
// endpoint does not exist (nor outside drain mode), a wrong secret is refused, and only the right one runs the drain.
import { describe, it, expect, vi, beforeEach } from "vitest";

const holder = vi.hoisted(() => ({
  config: { scheduledSweepSecret: "", generationDrainOnly: true },
  run: vi.fn(),
}));
vi.mock("../../src/config/env.js", () => ({ config: holder.config }));
vi.mock("../../src/jobs/workers/generationDrain.js", () => ({
  runGenerationDrain: holder.run,
}));

import { runGenerationDrainHandler } from "../../src/controllers/generationDrain.controller.js";

function call(headerValue?: string) {
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  const next = vi.fn();
  const req = {
    header: (name: string) =>
      name.toLowerCase() === "x-sweep-secret" ? headerValue : undefined,
  };
  const done = runGenerationDrainHandler(
    req as never,
    { status } as never,
    next
  );
  return { done, status, json, next };
}

beforeEach(() => {
  holder.config.scheduledSweepSecret = "";
  holder.config.generationDrainOnly = true;
  holder.run.mockReset().mockResolvedValue({
    completed: 0,
    failed: 0,
    ms: 5000,
    stoppedBy: "settled",
  });
});

describe("POST /api/internal/generation/drain handler", () => {
  it("answers 404 and runs nothing while no secret is configured, even with a header", async () => {
    const c = call("anything");
    await c.done;
    expect(
      (c.next.mock.calls[0]?.[0] as { statusCode: number }).statusCode
    ).toBe(404);
    expect(holder.run).not.toHaveBeenCalled();
  });

  it("answers 404 and runs nothing outside drain mode, even with the right secret", async () => {
    holder.config.scheduledSweepSecret = "right-secret";
    holder.config.generationDrainOnly = false;
    const c = call("right-secret");
    await c.done;
    expect(
      (c.next.mock.calls[0]?.[0] as { statusCode: number }).statusCode
    ).toBe(404);
    expect(holder.run).not.toHaveBeenCalled();
  });

  it("answers 401 and runs nothing for a missing or wrong secret", async () => {
    holder.config.scheduledSweepSecret = "right-secret";
    for (const header of [undefined, "", "wrong-secret"]) {
      const c = call(header);
      await c.done;
      expect(
        (c.next.mock.calls[0]?.[0] as { statusCode: number }).statusCode
      ).toBe(401);
    }
    expect(holder.run).not.toHaveBeenCalled();
  });

  it("answers only once the drain is over, with its counts in the usual envelope", async () => {
    holder.config.scheduledSweepSecret = "right-secret";
    let finish: (value: unknown) => void = () => undefined;
    holder.run.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const c = call("right-secret");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(c.status).not.toHaveBeenCalled();
    finish({ completed: 7, failed: 0, ms: 61000, stoppedBy: "settled" });
    await c.done;
    expect(c.status).toHaveBeenCalledWith(200);
    expect(c.json).toHaveBeenCalledWith({
      success: true,
      data: { completed: 7, failed: 0, ms: 61000, stoppedBy: "settled" },
    });
  });
});
