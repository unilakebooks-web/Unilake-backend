// What a failure that leaves a retry pending does to the RunPod job id of the page: a job that gave no
// image is forgotten (only if it is still the page's job), any other failure keeps it.
import { beforeEach, describe, expect, it, vi } from "vitest";

const { updateMany } = vi.hoisted(() => ({ updateMany: vi.fn(async () => ({ count: 1 })) }));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: { pageVersion: { updateMany } } }));
vi.mock("../../src/config/env.js", () => ({
  config: { runpod: { endpointId: "e", apiKey: "k" } },
}));

import { forgetFailedJob } from "../../src/jobs/workers/sd/forgetFailedJob.js";
import { AppError } from "../../src/utils/errors.js";

const tagged = (code: string, jobId?: string, message = "x") =>
  Object.assign(new AppError(message, 502, code), jobId ? { runpodJobId: jobId } : {});

beforeEach(() => updateMany.mockClear());

describe("forgetFailedJob", () => {
  it("clears the id, but only while it is still the id of the job that failed", async () => {
    await forgetFailedJob("pv-1", tagged("RUNPOD_JOB_FAILED", "job-1"));
    expect(updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: "pv-1", comfyJobId: "job-1" },
      data: { comfyJobId: null },
    });
  });

  it("forgets a job that gave no image or is unknown to RunPod", async () => {
    await forgetFailedJob("pv-1", tagged("RUNPOD_MALFORMED_OUTPUT", "job-1"));
    await forgetFailedJob("pv-1", tagged("RUNPOD_STATUS_FAILED", "job-1", "status check failed with HTTP 404"));
    expect(updateMany).toHaveBeenCalledTimes(2);
  });

  it("keeps the id when the failure came after the image (R2, database) or from an outage", async () => {
    await forgetFailedJob("pv-1", Object.assign(new Error("R2 upload failed"), { runpodJobId: "job-1" }));
    await forgetFailedJob("pv-1", tagged("RUNPOD_STATUS_FAILED", "job-1", "status check failed with HTTP 503"));
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("keeps the id when the job hit the polling limit", async () => {
    await forgetFailedJob("pv-1", tagged("RUNPOD_POLL_TIMEOUT", "job-1"));
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("does not clear when the failed job is not known", async () => {
    await forgetFailedJob("pv-1", tagged("RUNPOD_JOB_FAILED"));
    expect(updateMany).not.toHaveBeenCalled();
  });
});
