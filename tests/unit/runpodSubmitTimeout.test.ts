// What the RunPod client does when the submit or a status read hangs: a submit with no answer is never repeated
// (the job may be running and paid for), a status read is.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/config/env.js", () => ({
  config: { runpod: { endpointId: "e", apiKey: "k", executionTimeoutMs: 300000 } },
}));

import { isSubmitOutcomeUnknown, submitAndAwaitResult } from "../../src/jobs/workers/sd/runpodClient.js";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const timeout = () => Promise.reject(new DOMException("timed out", "TimeoutError"));
const params = { workflow: {}, images: [] };
const done = () =>
  json({ id: "j1", status: "COMPLETED", output: { images: [{ data: "aGk=", filename: "a", type: "base64" }] } });

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("RunPod submit and status time-outs", () => {
  it("normal run: one submit, one status read, both with a time limit", async () => {
    fetchMock.mockResolvedValueOnce(json({ id: "j1", status: "IN_QUEUE" })).mockResolvedValueOnce(done());
    const r = await submitAndAwaitResult(params);
    expect(r.jobId).toBe("j1");
    expect(fetchMock.mock.calls.every(([, o]) => o.signal instanceof AbortSignal)).toBe(true);
  });

  it("a submit that times out is reported as unknown and is not repeated", async () => {
    fetchMock.mockImplementationOnce(timeout);
    const err = await submitAndAwaitResult(params).catch((e) => e);
    expect(isSubmitOutcomeUnknown(err)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a connection that broke mid-request is unknown too", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }));
    expect(isSubmitOutcomeUnknown(await submitAndAwaitResult(params).catch((e) => e))).toBe(true);
  });

  it("a request that never left (DNS or refused) is a plain error, safe to run again", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } }));
    const err = await submitAndAwaitResult(params).catch((e) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect(isSubmitOutcomeUnknown(err)).toBe(false);
  });

  it("an OK answer that cannot be read is unknown (the job exists)", async () => {
    fetchMock.mockResolvedValueOnce(new Response("not json", { status: 200 }));
    expect(isSubmitOutcomeUnknown(await submitAndAwaitResult(params).catch((e) => e))).toBe(true);
  });

  it("a clean 4xx rejection is a plain error, not unknown", async () => {
    fetchMock.mockResolvedValueOnce(json({ error: "bad" }, 401));
    const err = await submitAndAwaitResult(params).catch((e) => e);
    expect(err.code).toBe("RUNPOD_SUBMIT_FAILED");
    expect(isSubmitOutcomeUnknown(err)).toBe(false);
  });

  it.each([500, 502, 503, 504])("a %i answer to the submit is unknown and not repeated", async (status) => {
    fetchMock.mockResolvedValueOnce(json({ error: "gateway" }, status));
    const err = await submitAndAwaitResult(params).catch((e) => e);
    expect(isSubmitOutcomeUnknown(err)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a status read that times out is retried and the job still completes", async () => {
    fetchMock
      .mockResolvedValueOnce(json({ id: "j1", status: "IN_QUEUE" }))
      .mockImplementationOnce(timeout)
      .mockResolvedValueOnce(done());
    const p = submitAndAwaitResult(params);
    await vi.advanceTimersByTimeAsync(2000);
    expect((await p).jobId).toBe("j1");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
