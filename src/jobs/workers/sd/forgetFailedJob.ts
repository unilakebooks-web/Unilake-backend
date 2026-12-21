import { prisma } from "../../../lib/prisma.js";
import { failedJobId, isUnusableJobError } from "./runpodClient.js";

/**
 * After a failure that leaves a retry pending: forgets the RunPod job of the page when that job gave no image, so
 * the retry submits a new one. A job whose image came back (the failure was after it) keeps its id, so the retry
 * does not pay for it again. Only the id of the job that failed is cleared: a late failure of an older run must not
 * wipe the id of a newer job. When the failed job is not known, nothing is cleared.
 */
export async function forgetFailedJob(pageVersionId: string, err: unknown): Promise<void> {
  const failedJob = failedJobId(err);
  if (!failedJob || !isUnusableJobError(err)) return;
  await prisma.pageVersion.updateMany({
    where: { id: pageVersionId, comfyJobId: failedJob },
    data: { comfyJobId: null },
  });
}
