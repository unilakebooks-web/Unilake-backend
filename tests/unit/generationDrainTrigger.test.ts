// After page jobs are queued the server sends itself a drain request (see generationDrainTrigger.ts). The caller
// waits only until that request is written out, never for the drain, and is never broken by it; only one request is
// in flight per process while its drain takes jobs; a quick failure that may pass is tried again; a refused drain runs
// the queue here for a short while without blocking the next request, and an unreachable one leaves it to the next request. A real local HTTP server plays the drain endpoint.
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const holder = vi.hoisted(() => ({
  config: {
    nodeEnv: "test",
    generationDrainOnly: true,
    betterAuthUrl: "",
    scheduledSweepSecret: "a-sweep-secret-of-some-length",
  },
  counts: { waiting: 0, prioritized: 0, delayed: 0, active: 0 } as Record<
    string,
    number
  >,
  countsFail: false,
  localDrain: vi.fn(async (_options?: unknown) => ({
    completed: 0,
    failed: 0,
    ms: 0,
    stoppedBy: "settled",
  })),
}));
vi.mock("../../src/config/env.js", () => ({ config: holder.config }));
vi.mock("../../src/jobs/queues.js", () => ({
  sdGenerationQueue: {
    getJobCounts: async () => {
      if (holder.countsFail) throw new Error("redis down");
      return holder.counts;
    },
  },
}));
vi.mock("../../src/jobs/workers/generationDrain.js", () => ({
  runGenerationDrain: holder.localDrain,
}));

import {
  requestGenerationDrain,
  requestGenerationDrainIfQueued,
} from "../../src/jobs/generationDrainTrigger.js";

type Answer = { status: number; afterMs: number; data: unknown } | "reset";
type Seen = { method?: string; url?: string; secret?: string };
const seen: Seen[] = [];
// How the fake drain endpoint answers the next requests, in order; then `usual`.
let answers: Answer[] = [];
const usual: Answer = {
  status: 200,
  afterMs: 0,
  data: { stoppedBy: "settled" },
};
let server: http.Server;
let address = "";

beforeAll(async () => {
  server = http.createServer((req, res) => {
    seen.push({
      method: req.method,
      url: req.url,
      secret: req.headers["x-sweep-secret"] as string | undefined,
    });
    const answer = answers.shift() ?? usual;
    if (answer === "reset") {
      req.socket.destroy();
      return;
    }
    setTimeout(() => {
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ success: answer.status < 300, data: answer.data })
      );
    }, answer.afterMs);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
afterAll(() => {
  server.close();
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(async () => {
  // Let a request of the previous test finish, so the in-flight flag starts clear.
  await pause(150);
  seen.length = 0;
  answers = [];
  holder.config.generationDrainOnly = true;
  holder.config.betterAuthUrl = address;
  holder.counts = { waiting: 0, prioritized: 0, delayed: 0, active: 0 };
  holder.countsFail = false;
  holder.localDrain.mockReset().mockResolvedValue({
    completed: 0,
    failed: 0,
    ms: 0,
    stoppedBy: "settled",
  });
});

describe("drain trigger", () => {
  it("sends nothing when drain mode is off", async () => {
    holder.config.generationDrainOnly = false;
    await requestGenerationDrain();
    await pause(150);
    expect(seen).toHaveLength(0);
  });

  it("resolves once the request is written out, long before the drain answers, and posts with the secret", async () => {
    answers = [{ status: 200, afterMs: 1000, data: { stoppedBy: "settled" } }];
    const startedAt = Date.now();
    await requestGenerationDrain();
    expect(Date.now() - startedAt).toBeLessThan(500);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toEqual({
      method: "POST",
      url: "/api/internal/generation/drain",
      secret: "a-sweep-secret-of-some-length",
    });
    await pause(1100);
  });

  it("keeps one request in flight; calls meanwhile lead to exactly one more after it", async () => {
    answers = [{ status: 200, afterMs: 300, data: { stoppedBy: "settled" } }];
    await requestGenerationDrain();
    await requestGenerationDrain();
    await requestGenerationDrain();
    await pause(100);
    expect(seen).toHaveLength(1);
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await pause(150);
    expect(seen).toHaveLength(2);
  });

  it("asks again when the drain stopped at its intake limit", async () => {
    answers = [{ status: 200, afterMs: 0, data: { stoppedBy: "limit" } }];
    await requestGenerationDrain();
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await pause(150);
    expect(seen).toHaveLength(2);
  });

  it("tries again after a 503, and the second try reaches the drain", async () => {
    answers = [{ status: 503, afterMs: 0, data: {} }];
    await requestGenerationDrain();
    await vi.waitFor(() => expect(seen).toHaveLength(2), { timeout: 4000 });
    await pause(150);
    expect(holder.localDrain).not.toHaveBeenCalled();
  });

  it("tries again after a reset connection", async () => {
    answers = ["reset"];
    await requestGenerationDrain();
    await vi.waitFor(() => expect(seen).toHaveLength(2), { timeout: 4000 });
    await pause(150);
    expect(holder.localDrain).not.toHaveBeenCalled();
  });

  it("on 404 runs the queue here for a short while, and a later call still sends a drain request", async () => {
    answers = [{ status: 404, afterMs: 0, data: {} }];
    // The local run is still going when the next pages are queued.
    holder.localDrain.mockReturnValue(new Promise(() => {}));
    await requestGenerationDrain();
    await vi.waitFor(() => expect(holder.localDrain).toHaveBeenCalledTimes(1));
    expect(holder.localDrain.mock.calls[0]?.[0]).toEqual({ intakeMs: 60000 });
    expect(seen).toHaveLength(1);

    await requestGenerationDrain();
    await vi.waitFor(() => expect(seen).toHaveLength(2));
  });

  it("never throws, waits at most a few seconds when nothing answers, and leaves the queue to the next request", async () => {
    holder.config.betterAuthUrl = "http://127.0.0.1:1/";
    const startedAt = Date.now();
    await expect(requestGenerationDrain()).resolves.toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(3000);
    // Three tries over about seven seconds, then nothing runs here: that would make pages without CPU.
    await pause(9000);
    expect(holder.localDrain).not.toHaveBeenCalled();
    // The slot is free again, so the next queued page sends a request.
    holder.config.betterAuthUrl = address;
    await requestGenerationDrain();
    await vi.waitFor(() => expect(seen).toHaveLength(1));
  }, 15000);

  it("asks again when the drain was stopped by a shutdown", async () => {
    answers = [{ status: 200, afterMs: 0, data: { stoppedBy: "shutdown" } }];
    await requestGenerationDrain();
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await pause(150);
    expect(seen).toHaveLength(2);
  });

  it("sends another request once the open one is older than the drain's intake limit", async () => {
    const realNow = Date.now.bind(Date);
    let offset = 0;
    const clock = vi
      .spyOn(Date, "now")
      .mockImplementation(() => realNow() + offset);
    try {
      answers = [{ status: 200, afterMs: 1500, data: { stoppedBy: "limit" } }];
      await requestGenerationDrain();
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      // Still open and young: a call only notes that another request should follow.
      await requestGenerationDrain();
      await pause(100);
      expect(seen).toHaveLength(1);
      // Older than the intake limit: its drain may be finishing without taking jobs, so the call sends a request.
      offset = 31 * 60 * 1000;
      await requestGenerationDrain();
      await vi.waitFor(() => expect(seen).toHaveLength(2));
    } finally {
      clock.mockRestore();
      // Let both requests and the follow-up the "limit" answer asks for finish before the next test.
      await pause(2500);
    }
  });

  it("asks again, without running the queue here, when a long drain is cut off", async () => {
    const realNow = Date.now.bind(Date);
    let offset = 0;
    const clock = vi
      .spyOn(Date, "now")
      .mockImplementation(() => realNow() + offset);
    try {
      answers = [{ status: 504, afterMs: 50, data: {} }];
      await requestGenerationDrain();
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      offset = 31 * 1000; // the request "ran" past the quick-failure window
      await vi.waitFor(() => expect(seen).toHaveLength(2));
      expect(holder.localDrain).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });
});

describe("scheduled sweep safety net", () => {
  it("asks for a drain only when jobs are queued or held, and never throws", async () => {
    await requestGenerationDrainIfQueued();
    await pause(150);
    expect(seen).toHaveLength(0);

    holder.counts = { waiting: 0, prioritized: 0, delayed: 0, active: 1 };
    await requestGenerationDrainIfQueued();
    await vi.waitFor(() => expect(seen).toHaveLength(1));

    await pause(150);
    holder.countsFail = true;
    await expect(requestGenerationDrainIfQueued()).resolves.toBeUndefined();
  });

  it("does nothing when drain mode is off", async () => {
    holder.config.generationDrainOnly = false;
    holder.counts = { waiting: 3, prioritized: 0, delayed: 0, active: 0 };
    await requestGenerationDrainIfQueued();
    await pause(150);
    expect(seen).toHaveLength(0);
  });
});
