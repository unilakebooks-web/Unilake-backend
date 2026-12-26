// The once-a-day keep-awake check, with the database, the mail and the network mocked: a tiny job only after a quiet
// spell and at most once a day, a failed send that is tried again and never throws, and a mail to the team when the
// endpoint allows fewer workers than expected.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const db = vi.hoisted(() => ({
  pageVersion: { findFirst: vi.fn() },
  systemConfig: {
    findUnique: vi.fn(),
    updateMany: vi.fn(),
    createMany: vi.fn(),
    upsert: vi.fn(),
    deleteMany: vi.fn(),
  },
}));
const settings = vi.hoisted(() => ({
  teamAlertEmails: ["a@example.test"] as string[],
  runpod: {
    apiKey: "test-key",
    endpointId: "ep1",
    lowBalanceUsd: 10,
    expectedMaxWorkers: 7,
  },
}));
const notify = vi.hoisted(() => vi.fn());
const warn = vi.hoisted(() => vi.fn());
const logError = vi.hoisted(() => vi.fn());

vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn, error: logError, debug: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({ config: settings }));
vi.mock("../../src/services/teamMail.service.js", () => ({
  notifyTeamLowRunpodBalance: vi.fn(),
  notifyTeamRunpodWorkersLow: notify,
}));

import {
  KeepAwakeNotSentError,
  keepRunpodAwake,
  readMaxWorkers,
  sendKeepAwakeJob,
} from "../../src/services/runpodKeepAwake.service.js";

// 11:00 in India on 20 December, after the quiet hours.
const ELEVEN = new Date("2026-12-20T05:30:00Z");
const DAY = 24 * 60 * 60 * 1000;
const daysBefore = (days: number) => new Date(ELEVEN.getTime() - days * DAY);
const RUN_URL = "https://api.runpod.ai/v2/ep1/run";
const ENDPOINT_URL = "https://api.runpod.io/v2/serverless/ep1";
const fetchMock = vi.fn();
let maxWorkers: unknown = 7;

const answer = (body: unknown, status = 200) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    })
  );
const calls = (url: string) =>
  fetchMock.mock.calls.filter(([called]) => called === url);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetchMock);
  settings.teamAlertEmails = ["a@example.test"];
  settings.runpod = {
    apiKey: "test-key",
    endpointId: "ep1",
    lowBalanceUsd: 10,
    expectedMaxWorkers: 7,
  };
  maxWorkers = 7;
  // Each day key is free, so this run takes it.
  db.systemConfig.updateMany.mockResolvedValue({ count: 1 });
  db.systemConfig.createMany.mockResolvedValue({ count: 0 });
  db.systemConfig.findUnique.mockResolvedValue(null);
  db.systemConfig.upsert.mockResolvedValue({});
  db.systemConfig.deleteMany.mockResolvedValue({ count: 1 });
  db.pageVersion.findFirst.mockResolvedValue({ createdAt: daysBefore(6) });
  notify.mockResolvedValue(1);
  fetchMock.mockImplementation((url: string) =>
    url === RUN_URL
      ? answer({ id: "job-1", status: "IN_QUEUE" })
      : answer({ id: "ep1", workers: { min: 0, max: maxWorkers } })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the requests", () => {
  it("sends a job without a workflow, with the key, a short run limit and a time limit", async () => {
    expect(await sendKeepAwakeJob()).toBe("job-1");
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(RUN_URL);
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bearer test-key");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(init.body);
    expect(body.input).toEqual({ keepAwake: true });
    expect(body.input.workflow).toBeUndefined();
    expect(body.policy.executionTimeout).toBe(30000);
  });

  it("tells a job that was certainly not queued (refused, or never left) from one that may have been", async () => {
    fetchMock.mockImplementationOnce(() => answer({ error: "no" }, 401));
    await expect(sendKeepAwakeJob()).rejects.toBeInstanceOf(
      KeepAwakeNotSentError
    );
    fetchMock.mockImplementationOnce(() =>
      Promise.reject(
        Object.assign(new TypeError("fetch failed"), {
          cause: { code: "ECONNREFUSED" },
        })
      )
    );
    await expect(sendKeepAwakeJob()).rejects.toBeInstanceOf(
      KeepAwakeNotSentError
    );
    // A 5xx, a timeout or an answer without an id may hide a queued job.
    fetchMock.mockImplementationOnce(() => answer({ error: "busy" }, 503));
    const busy = sendKeepAwakeJob();
    await expect(busy).rejects.toThrow("HTTP 503");
    await expect(busy).rejects.not.toBeInstanceOf(KeepAwakeNotSentError);
    fetchMock.mockImplementationOnce(() =>
      Promise.reject(new DOMException("timed out", "TimeoutError"))
    );
    await expect(sendKeepAwakeJob()).rejects.not.toBeInstanceOf(
      KeepAwakeNotSentError
    );
    fetchMock.mockImplementationOnce(() => answer({ status: "IN_QUEUE" }));
    await expect(sendKeepAwakeJob()).rejects.toThrow("without a job id");
  });

  it("reads max workers from the endpoint and throws on a refused key or another shape", async () => {
    maxWorkers = 2;
    expect(await readMaxWorkers()).toBe(2);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(ENDPOINT_URL);
    expect(init.method).toBe("GET");
    expect(init.headers.Authorization).toBe("Bearer test-key");
    fetchMock.mockImplementationOnce(() => answer({ title: "Forbidden" }, 403));
    await expect(readMaxWorkers()).rejects.toThrow("HTTP 403");
    fetchMock.mockImplementationOnce(() => answer({ workersMax: 7 }));
    await expect(readMaxWorkers()).rejects.toThrow("without max workers");
  });
});

describe("the keep-awake job", () => {
  it("is sent when no page went to the endpoint for more than four days, and the time is kept", async () => {
    expect(await keepRunpodAwake(ELEVEN)).toBe(1);
    expect(calls(RUN_URL)).toHaveLength(1);
    const kept = db.systemConfig.upsert.mock.calls.find(
      ([arg]) => arg.where.key === "runpod_awake_pinged_at"
    );
    expect(kept?.[0].update).toEqual({ value: ELEVEN.toISOString() });
  });

  it("is not sent when a page went to the endpoint less than four days ago", async () => {
    db.pageVersion.findFirst.mockResolvedValue({ createdAt: daysBefore(3.9) });
    expect(await keepRunpodAwake(ELEVEN)).toBe(0);
    expect(calls(RUN_URL)).toHaveLength(0);
    // Only pages that were sent to the endpoint count.
    expect(db.pageVersion.findFirst.mock.calls[0]?.[0].where).toEqual({
      comfyJobId: { not: null },
    });
  });

  it("counts a recent keep-awake job like a page", async () => {
    db.pageVersion.findFirst.mockResolvedValue({ createdAt: daysBefore(30) });
    db.systemConfig.findUnique.mockResolvedValue({
      value: daysBefore(1).toISOString(),
    });
    expect(await keepRunpodAwake(ELEVEN)).toBe(0);
    expect(calls(RUN_URL)).toHaveLength(0);
  });

  it("is sent when no page was ever sent", async () => {
    db.pageVersion.findFirst.mockResolvedValue(null);
    expect(await keepRunpodAwake(ELEVEN)).toBe(1);
    expect(calls(RUN_URL)).toHaveLength(1);
  });

  it("is looked at once a day: a run that finds the day taken sends nothing", async () => {
    db.systemConfig.updateMany.mockResolvedValue({ count: 0 });
    db.systemConfig.createMany.mockResolvedValue({ count: 0 });
    expect(await keepRunpodAwake(ELEVEN)).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("gives the day back when the job was refused, so the next run tries again, and logs it once a day", async () => {
    fetchMock.mockImplementation((url: string) =>
      url === RUN_URL
        ? answer({ error: "no" }, 401)
        : answer({ workers: { max: 7 } })
    );
    expect(await keepRunpodAwake(ELEVEN)).toBe(0);
    expect(logError).toHaveBeenCalledTimes(1);
    expect(db.systemConfig.deleteMany).toHaveBeenCalledWith({
      where: { key: "runpod_awake_checked_on", value: "2026-12-20" },
    });
    // The next run finds the warning day taken: no second error.
    db.systemConfig.updateMany.mockImplementation(
      async ({ where }: { where: { key: string } }) => ({
        count: where.key === "runpod_awake_warned_on" ? 0 : 1,
      })
    );
    expect(await keepRunpodAwake(ELEVEN)).toBe(0);
    expect(logError).toHaveBeenCalledTimes(1);
    expect(calls(RUN_URL)).toHaveLength(2);
  });

  it("keeps the day when the job may have been queued, so an outage never sends one every run, and notes no send", async () => {
    fetchMock.mockImplementation((url: string) =>
      url === RUN_URL
        ? answer({ error: "busy" }, 503)
        : answer({ workers: { max: 7 } })
    );
    expect(await keepRunpodAwake(ELEVEN)).toBe(0);
    expect(calls(RUN_URL)).toHaveLength(1);
    expect(
      db.systemConfig.deleteMany.mock.calls.some(
        ([arg]) => arg.where.key === "runpod_awake_checked_on"
      )
    ).toBe(false);
    // Not noted as sent: tomorrow's check sends again if still nothing went out.
    expect(
      db.systemConfig.upsert.mock.calls.some(
        ([arg]) => arg.where.key === "runpod_awake_pinged_at"
      )
    ).toBe(false);
  });

  it("keeps the day when the job went out but could not be noted", async () => {
    db.systemConfig.upsert.mockRejectedValue(new Error("db down"));
    expect(await keepRunpodAwake(ELEVEN)).toBe(1);
    expect(calls(RUN_URL)).toHaveLength(1);
    expect(
      db.systemConfig.deleteMany.mock.calls.some(
        ([arg]) => arg.where.key === "runpod_awake_checked_on"
      )
    ).toBe(false);
  });

  it("on a usual day the 10 am run reads max workers though the job check was done at midnight", async () => {
    db.systemConfig.updateMany.mockImplementation(
      async ({ where }: { where: { key: string } }) => ({
        count: where.key === "runpod_awake_checked_on" ? 0 : 1,
      })
    );
    maxWorkers = 2;
    expect(await keepRunpodAwake(ELEVEN)).toBe(1);
    expect(calls(RUN_URL)).toHaveLength(0);
    expect(notify).toHaveBeenCalledWith(2, 7, ELEVEN);
  });

  it("is sent in the quiet hours and without team addresses too", async () => {
    settings.teamAlertEmails = [];
    expect(await keepRunpodAwake(new Date("2026-12-19T20:00:00Z"))).toBe(1);
    expect(calls(RUN_URL)).toHaveLength(1);
    expect(calls(ENDPOINT_URL)).toHaveLength(0);
  });

  it("does nothing without a key or an endpoint, and a database failure never throws", async () => {
    settings.runpod.apiKey = "";
    expect(await keepRunpodAwake(ELEVEN)).toBe(0);
    settings.runpod.apiKey = "test-key";
    settings.runpod.endpointId = "";
    expect(await keepRunpodAwake(ELEVEN)).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    settings.runpod.endpointId = "ep1";
    db.systemConfig.updateMany.mockRejectedValue(new Error("db down"));
    await expect(keepRunpodAwake(ELEVEN)).resolves.toBe(0);
  });
});

describe("the max workers check", () => {
  beforeEach(() => {
    db.pageVersion.findFirst.mockResolvedValue({ createdAt: daysBefore(1) });
  });

  it("mails the team once when max workers is lower than expected", async () => {
    maxWorkers = 2;
    expect(await keepRunpodAwake(ELEVEN)).toBe(1);
    expect(notify).toHaveBeenCalledWith(2, 7, ELEVEN);
  });

  it("sends nothing when max workers is as expected or higher, and uses the setting", async () => {
    expect(await keepRunpodAwake(ELEVEN)).toBe(0);
    settings.runpod.expectedMaxWorkers = 5;
    maxWorkers = 5;
    expect(await keepRunpodAwake(ELEVEN)).toBe(0);
    expect(notify).not.toHaveBeenCalled();
  });

  it("logs a failed read as one error and keeps the day, so the key without the scope is not asked every run", async () => {
    fetchMock.mockImplementation((url: string) =>
      url === RUN_URL
        ? answer({ id: "job-1" })
        : answer({ title: "Forbidden" }, 403)
    );
    expect(await keepRunpodAwake(ELEVEN)).toBe(0);
    expect(logError).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
    expect(db.systemConfig.deleteMany).not.toHaveBeenCalled();
  });

  it("gives the day back when the mail found no room, so the next run tries again", async () => {
    maxWorkers = 0;
    notify.mockResolvedValue(0);
    expect(await keepRunpodAwake(ELEVEN)).toBe(0);
    expect(db.systemConfig.deleteMany).toHaveBeenCalledWith({
      where: { key: "runpod_workers_checked_on", value: "2026-12-20" },
    });
  });

  it("reads nothing in the quiet hours or without team addresses", async () => {
    expect(await keepRunpodAwake(new Date("2026-12-20T04:29:00Z"))).toBe(0);
    settings.teamAlertEmails = [];
    expect(await keepRunpodAwake(ELEVEN)).toBe(0);
    expect(calls(ENDPOINT_URL)).toHaveLength(0);
  });
});
