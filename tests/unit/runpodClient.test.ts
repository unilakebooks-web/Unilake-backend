// RunPod's own states, as our client reads them. A job RunPod reports TIMED_OUT must
// fail at once like FAILED and CANCELLED, so BullMQ retries within seconds; before,
// the client kept polling it for the full ~17 minute cap.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/config/env.js", () => ({
  config: {
    runpod: { endpointId: "test-endpoint", apiKey: "test-key", executionTimeoutMs: 300000 },
  },
}));

import sharp from "sharp";
import { AppError } from "../../src/utils/errors.js";
import {
  failedJobId,
  isUnusableJobError,
  resumableJobId,
  submitAndAwaitResult,
} from "../../src/jobs/workers/sd/runpodClient.js";

const PARAMS = { workflow: {}, images: [] } as never;

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

/** fetch answering /run with a job id, then each status in turn (the last one repeats). */
function stubRunpod(statuses: Array<Record<string, unknown>>) {
  let polled = 0;
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      calls.push(url);
      if (url.endsWith("/run"))
        return json({ id: "job-1", status: "IN_QUEUE" });
      const body = statuses[Math.min(polled, statuses.length - 1)]!;
      polled++;
      return json(body);
    })
  );
  return calls;
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("submitAndAwaitResult and RunPod job states", () => {
  for (const status of ["FAILED", "CANCELLED", "TIMED_OUT"]) {
    it(`${status} fails at once, after a single status check`, async () => {
      const calls = stubRunpod([{ id: "job-1", status, error: "boom" }]);
      await expect(submitAndAwaitResult(PARAMS)).rejects.toMatchObject({
        code: "RUNPOD_JOB_FAILED",
        statusCode: 502,
      });
      expect(calls).toHaveLength(2); // /run, then one /status: no waiting
    });
  }

  it("TIMED_OUT names the state in its message", async () => {
    stubRunpod([{ id: "job-1", status: "TIMED_OUT" }]);
    await expect(submitAndAwaitResult(PARAMS)).rejects.toThrow(/timed_out/);
  });

  it("keeps waiting while the job is IN_QUEUE or IN_PROGRESS, then returns the image", async () => {
    const calls = stubRunpod([
      { id: "job-1", status: "IN_QUEUE" },
      { id: "job-1", status: "IN_PROGRESS" },
      {
        id: "job-1",
        status: "COMPLETED",
        delayTime: 1000,
        executionTime: 2000,
        output: {
          images: [{ data: Buffer.from("png-bytes").toString("base64") }],
        },
      },
    ]);
    const pending = submitAndAwaitResult(PARAMS);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(5000);
    const result = await pending;
    expect(result.jobId).toBe("job-1");
    expect(result.imageBuffer.toString()).toBe("png-bytes");
    expect(calls).toHaveLength(4); // /run + three status checks
  });
});

// A second run of a page (its job lost its place in the queue, or the process restarted) must wait
// for the RunPod job that is already paid for instead of submitting another.
describe("submitAndAwaitResult with a job an earlier run submitted", () => {
  const COMPLETED = {
    id: "job-old",
    status: "COMPLETED",
    output: { images: [{ data: Buffer.from("png").toString("base64") }] },
  };

  /** fetch answering by url: the old job's status, and /run with a new id. */
  function stubByJob(oldJob: () => Response) {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(url);
        if (url.endsWith("/run")) return json({ id: "job-new", status: "IN_QUEUE" });
        if (url.endsWith("/status/job-old")) return oldJob();
        return json({ ...COMPLETED, id: "job-new" });
      })
    );
    return calls;
  }

  it("waits for that job and submits nothing", async () => {
    const calls = stubByJob(() => json(COMPLETED));
    const onSubmitted = vi.fn();
    const result = await submitAndAwaitResult(PARAMS, { resumeJobId: "job-old", onSubmitted });
    expect(result.jobId).toBe("job-old");
    expect(calls.some((url) => url.endsWith("/run"))).toBe(false);
    expect(onSubmitted).not.toHaveBeenCalled();
  });

  it("submits a new job when the old one failed, and reports the new id", async () => {
    const calls = stubByJob(() => json({ id: "job-old", status: "FAILED", error: "gone" }));
    const onSubmitted = vi.fn(async () => {});
    const result = await submitAndAwaitResult(PARAMS, { resumeJobId: "job-old", onSubmitted });
    expect(result.jobId).toBe("job-new");
    expect(calls.filter((url) => url.endsWith("/run"))).toHaveLength(1);
    expect(onSubmitted).toHaveBeenCalledExactlyOnceWith("job-new");
  });

  it("submits a new job when RunPod no longer knows the old one", async () => {
    stubByJob(() => new Response("not found", { status: 404 }));
    const result = await submitAndAwaitResult(PARAMS, { resumeJobId: "job-old" });
    expect(result.jobId).toBe("job-new");
  });

  it("submits a new job when the old one finished with no image", async () => {
    const calls = stubByJob(() => json({ id: "job-old", status: "COMPLETED", output: { images: [] } }));
    const result = await submitAndAwaitResult(PARAMS, { resumeJobId: "job-old" });
    expect(result.jobId).toBe("job-new");
    expect(calls.filter((url) => url.endsWith("/run"))).toHaveLength(1);
  });

  it("does not pay again when the old job's state is unknown (RunPod unreachable)", async () => {
    const calls = stubByJob(() => new Response("down", { status: 503 }));
    const pending = submitAndAwaitResult(PARAMS, { resumeJobId: "job-old" });
    const failure = expect(pending).rejects.toMatchObject({ code: "RUNPOD_STATUS_FAILED" });
    await vi.advanceTimersByTimeAsync(5000);
    await failure;
    expect(calls.some((url) => url.endsWith("/run"))).toBe(false);
  });

  it("an execution timeout is a dead job: a new one is submitted, once", async () => {
    const calls = stubByJob(() =>
      json({ id: "job-old", status: "FAILED", error: "executionTimeout exceeded" })
    );
    const result = await submitAndAwaitResult(PARAMS, { resumeJobId: "job-old" });
    expect(result.jobId).toBe("job-new");
    expect(calls.filter((url) => url.endsWith("/run"))).toHaveLength(1);
  });

  it("sends the execution timeout with every job, in milliseconds", async () => {
    const bodies: Array<{ policy?: { executionTimeout?: number } }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { body?: string }) => {
        if (url.endsWith("/run")) {
          bodies.push(JSON.parse(init!.body!));
          return json({ id: "job-new", status: "IN_QUEUE" });
        }
        return json({ ...COMPLETED, id: "job-new" });
      })
    );
    await submitAndAwaitResult(PARAMS);
    expect(bodies[0]!.policy).toEqual({ executionTimeout: 300000 });
  });

  it("keeps the id of a new job before waiting for it", async () => {
    const order: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/run")) return json({ id: "job-new", status: "IN_QUEUE" });
        order.push("status");
        return json({ ...COMPLETED, id: "job-new" });
      })
    );
    await submitAndAwaitResult(PARAMS, {
      onSubmitted: async (jobId) => {
        order.push(`kept ${jobId}`);
      },
    });
    expect(order).toEqual(["kept job-new", "status"]);
  });
});

// Which job a page's next run may wait for, and which failures make the worker forget a job.
describe("resumableJobId", () => {
  it("never resumes a page waiting to be made again (QUEUED), even with an id", () => {
    expect(resumableJobId("QUEUED", "job-old")).toBeNull();
  });
  it("resumes a GENERATING_SD page that has an id", () => {
    expect(resumableJobId("GENERATING_SD", "job-old")).toBe("job-old");
  });
  it("has nothing to resume without an id", () => {
    expect(resumableJobId("GENERATING_SD", null)).toBeNull();
  });
  it("does not resume from any other status", () => {
    for (const status of ["TEXT_STAMPING", "TEXT_STAMPED", "SD_READY", "FAILED"])
      expect(resumableJobId(status, "job-old")).toBeNull();
  });
});

// A result that is not a usable page (black, or the wrong size) is a dead job: the old job is replaced, a
// new one is retried by the worker, and the image is never returned.
describe("submitAndAwaitResult with a result check", () => {
  const png = (size: number, grey: number) =>
    sharp({ create: { width: size, height: size, channels: 3, background: { r: grey, g: grey, b: grey } } })
      .png()
      .toBuffer();
  const done = async (id: string, size: number, grey: number) => ({
    id,
    status: "COMPLETED",
    output: { images: [{ data: (await png(size, grey)).toString("base64") }] },
  });

  it("throws RUNPOD_BAD_OUTPUT for a black result and tags the job so its id is forgotten", async () => {
    stubRunpod([await done("job-1", 512, 0)]);
    const check = { pageVersionId: "pv", artwork: await png(1024, 120), mask: await png(1024, 0) };
    const err = await submitAndAwaitResult(PARAMS, { check }).catch((e) => e);
    expect(err).toMatchObject({ code: "RUNPOD_BAD_OUTPUT", statusCode: 502 });
    expect(isUnusableJobError(err)).toBe(true);
    expect(failedJobId(err)).toBe("job-1");
  });

  it("returns a usable result", async () => {
    stubRunpod([await done("job-1", 1024, 120)]);
    const check = { pageVersionId: "pv", artwork: await png(1024, 120), mask: await png(1024, 0) };
    const result = await submitAndAwaitResult(PARAMS, { check });
    expect(result.jobId).toBe("job-1");
  });

  it("replaces a resumed job whose result is black with a new one", async () => {
    const good = await done("job-new", 1024, 120);
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(url);
        if (url.endsWith("/run")) return json({ id: "job-new", status: "IN_QUEUE" });
        if (url.endsWith("/status/job-old")) return json(await done("job-old", 512, 0));
        return json(good);
      })
    );
    const check = { pageVersionId: "pv", artwork: await png(1024, 120), mask: await png(1024, 0) };
    const result = await submitAndAwaitResult(PARAMS, { resumeJobId: "job-old", check });
    expect(result.jobId).toBe("job-new");
    expect(calls.filter((url) => url.endsWith("/run"))).toHaveLength(1);
  });
});

describe("isUnusableJobError", () => {
  const err = (code: string, message = "x") => new AppError(message, 502, code);
  it("forgets a job that failed, gave no image or is unknown to RunPod", () => {
    expect(isUnusableJobError(err("RUNPOD_JOB_FAILED"))).toBe(true);
    expect(isUnusableJobError(err("RUNPOD_MALFORMED_OUTPUT"))).toBe(true);
    expect(isUnusableJobError(err("RUNPOD_BAD_OUTPUT"))).toBe(true);
    expect(isUnusableJobError(err("RUNPOD_STATUS_FAILED", "RunPod status check failed with HTTP 404"))).toBe(true);
  });
  it("keeps a job that hit the polling limit: it may still be queued or running, and billed", () => {
    expect(isUnusableJobError(err("RUNPOD_POLL_TIMEOUT"))).toBe(false);
  });
  it("keeps a job when the failure came after its image, or from an outage", () => {
    expect(isUnusableJobError(new Error("R2 upload failed"))).toBe(false);
    expect(isUnusableJobError(err("RUNPOD_STATUS_FAILED", "RunPod status check failed with HTTP 503"))).toBe(false);
    expect(isUnusableJobError("string")).toBe(false);
  });
});

describe("failedJobId", () => {
  it("names the job a failure came from, for a new job and for a resumed one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/run")
          ? json({ id: "job-new", status: "IN_QUEUE" })
          : json({ id: "x", status: "FAILED", error: "boom" })
      )
    );
    await expect(submitAndAwaitResult(PARAMS)).rejects.toSatisfy((e) => failedJobId(e) === "job-new");
    // the resumed job cannot be reached, so the error names it
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/run")
          ? json({ id: "job-new", status: "IN_QUEUE" })
          : url.endsWith("/status/job-old")
            ? new Response("x", { status: 503 })
            : json({ id: "job-new", status: "FAILED" })
      )
    );
    const pending = submitAndAwaitResult(PARAMS, { resumeJobId: "job-old" });
    const failure = expect(pending).rejects.toSatisfy((e) => failedJobId(e) === "job-old");
    await vi.advanceTimersByTimeAsync(5000);
    await failure;
  });

  it("is null for an error with no job, such as a rejected submission", () => {
    expect(failedJobId(new Error("x"))).toBeNull();
    expect(failedJobId(null)).toBeNull();
  });
});
