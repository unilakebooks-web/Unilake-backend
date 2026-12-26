// After page jobs are queued the server sends itself a drain request (see generationDrainTrigger.ts). The request
// must never delay or break the caller, only one may be in flight per process, and a drain that cannot be reached
// must not leave the pages waiting. A real local HTTP server plays the drain endpoint.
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
  localDrain: vi.fn(async () => ({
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

type Seen = { method?: string; url?: string; secret?: string };
const seen: Seen[] = [];
// How the fake drain endpoint answers the next requests.
let answer: { status: number; afterMs: number; data: unknown } = {
  status: 200,
  afterMs: 0,
  data: {},
};
let server: http.Server;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    seen.push({
      method: req.method,
      url: req.url,
      secret: req.headers["x-sweep-secret"] as string | undefined,
    });
    const { status, afterMs, data } = answer;
    setTimeout(() => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ success: status < 300, data }));
    }, afterMs);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  holder.config.betterAuthUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
afterAll(() => {
  server.close();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

beforeEach(async () => {
  // Let a request of the previous test finish, so the in-flight flag starts clear.
  await settle();
  seen.length = 0;
  answer = { status: 200, afterMs: 0, data: {} };
  holder.config.generationDrainOnly = true;
  holder.counts = { waiting: 0, prioritized: 0, delayed: 0, active: 0 };
  holder.countsFail = false;
  holder.localDrain.mockClear();
});

describe("drain trigger", () => {
  it("sends nothing when drain mode is off", async () => {
    holder.config.generationDrainOnly = false;
    requestGenerationDrain();
    await settle();
    expect(seen).toHaveLength(0);
  });

  it("returns at once, before the drain answers, and posts to the drain endpoint with the secret", async () => {
    answer = { status: 200, afterMs: 300, data: { stoppedBy: "settled" } };
    const startedAt = Date.now();
    expect(requestGenerationDrain()).toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(50);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toEqual({
      method: "POST",
      url: "/api/internal/generation/drain",
      secret: "a-sweep-secret-of-some-length",
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
  });

  it("keeps one request in flight; calls meanwhile lead to exactly one more after it", async () => {
    answer = { status: 200, afterMs: 200, data: { stoppedBy: "settled" } };
    requestGenerationDrain();
    requestGenerationDrain();
    requestGenerationDrain();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(seen).toHaveLength(1);
    answer = { status: 200, afterMs: 0, data: { stoppedBy: "settled" } };
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await settle();
    expect(seen).toHaveLength(2);
  });

  it("asks again when the drain stopped at its intake limit", async () => {
    answer = { status: 200, afterMs: 300, data: { stoppedBy: "limit" } };
    requestGenerationDrain();
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    answer = { status: 200, afterMs: 0, data: { stoppedBy: "settled" } };
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await settle();
    expect(seen).toHaveLength(2);
  });

  it("never throws; a drain that cannot be reached runs the queue in this process instead", async () => {
    answer = { status: 404, afterMs: 0, data: {} };
    expect(() => requestGenerationDrain()).not.toThrow();
    await vi.waitFor(() => expect(holder.localDrain).toHaveBeenCalledTimes(1));

    await settle();
    const url = holder.config.betterAuthUrl;
    holder.config.betterAuthUrl = "not an address";
    try {
      expect(() => requestGenerationDrain()).not.toThrow();
      await vi.waitFor(() =>
        expect(holder.localDrain).toHaveBeenCalledTimes(2)
      );
    } finally {
      holder.config.betterAuthUrl = url;
    }
  });

  it("asks again, without running the queue here, when a long drain is cut off", async () => {
    const realNow = Date.now.bind(Date);
    let offset = 0;
    const clock = vi
      .spyOn(Date, "now")
      .mockImplementation(() => realNow() + offset);
    try {
      answer = { status: 504, afterMs: 50, data: {} };
      requestGenerationDrain();
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      offset = 31 * 1000; // the request "ran" past the quick-failure window
      answer = { status: 200, afterMs: 0, data: { stoppedBy: "settled" } };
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
    await settle();
    expect(seen).toHaveLength(0);

    holder.counts = { waiting: 0, prioritized: 0, delayed: 0, active: 1 };
    await requestGenerationDrainIfQueued();
    await vi.waitFor(() => expect(seen).toHaveLength(1));

    await settle();
    holder.countsFail = true;
    await expect(requestGenerationDrainIfQueued()).resolves.toBeUndefined();
  });

  it("does nothing when drain mode is off", async () => {
    holder.config.generationDrainOnly = false;
    holder.counts = { waiting: 3, prioritized: 0, delayed: 0, active: 0 };
    await requestGenerationDrainIfQueued();
    await settle();
    expect(seen).toHaveLength(0);
  });
});
