import { prisma } from "../lib/prisma.js";
import type { DataRequest } from "../generated/prisma/client.js";
import {
  DATA_REQUEST_DUE_MS,
  ERASURE_COOLING_OFF_MS,
  ERASURE_STALE_RUN_MS,
  EXPORT_INTERVAL_MS,
  NOT_COVERED_UNVERIFIED,
} from "../config/dataRequests.js";
import {
  ConflictError,
  NotFoundError,
  TooManyRequestsError,
} from "../utils/errors.js";
import type {
  CreateDataRequestInput,
  ListDataRequestsQuery,
} from "../validators/dataRequest.schema.js";
import { buildDataExport } from "./dataExport.service.js";
import {
  defaultErasureDeps,
  findErasureBlockers,
  previewErasure,
  subjectOfRequest,
  type ErasureDeps,
} from "./dataErasure.service.js";
import { hasRecordsForAddress } from "./dataSubject.service.js";
import {
  notifyDataErasureRefused,
  notifyDataErasureRequested,
} from "./notification.service.js";

// The life of a request: recorded with its 30 day due date, cancelled, refused or run.

const OPEN_STATUSES = ["SCHEDULED", "WAITING", "RUNNING", "FAILED"] as const;

/** What a customer is shown of their own request. */
const customerView = (request: DataRequest) => ({
  id: request.id,
  status: request.status,
  requestedAt: request.requestedAt,
  dueAt: request.dueAt,
  runAfter: request.runAfter,
  waitReason: request.status === "WAITING" ? request.waitReason : null,
  canCancel: canCancel(request),
});

const canCancel = (request: DataRequest): boolean =>
  !request.filesStartedAt &&
  ["SCHEDULED", "WAITING", "FAILED"].includes(request.status);

async function ownSubject(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, emailVerified: true },
  });
  if (!user) throw new NotFoundError("Account not found");
  return {
    userId,
    email: user.email.toLowerCase(),
    emailConfirmed: user.emailVerified,
  };
}

const openErasure = (userId: string | null, email: string) =>
  prisma.dataRequest.findFirst({
    where: {
      type: "ERASE",
      status: { in: [...OPEN_STATUSES] },
      ...(userId ? { userId } : { userId: null, emailAtRequest: email }),
    },
  });

/** Creates the request unless one is open; the lock stops two at the same moment making two. */
async function createErasure(
  subject: { userId: string | null; email: string; emailConfirmed: boolean },
  now: Date,
  handledBy?: string
): Promise<{ request: DataRequest; created: boolean }> {
  return prisma.$transaction(async (tx) => {
    const lockKey = `data-erasure:${subject.userId ?? subject.email}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
    const open = await tx.dataRequest.findFirst({
      where: {
        type: "ERASE",
        status: { in: [...OPEN_STATUSES] },
        ...(subject.userId
          ? { userId: subject.userId }
          : { userId: null, emailAtRequest: subject.email }),
      },
    });
    if (open) return { request: open, created: false };
    const request = await tx.dataRequest.create({
      data: {
        userId: subject.userId,
        emailAtRequest: subject.email,
        emailConfirmed: subject.emailConfirmed,
        type: "ERASE",
        requestedAt: now,
        dueAt: new Date(now.getTime() + DATA_REQUEST_DUE_MS),
        runAfter: new Date(now.getTime() + ERASURE_COOLING_OFF_MS),
        ...(handledBy ? { handledBy } : {}),
      },
    });
    return { request, created: true };
  });
}

/**
 * Takes the day's one download before the copy is built, under a lock, so that calls made at the same
 * moment cannot each build one.
 */
async function reserveExport(
  subject: { userId: string; email: string; emailConfirmed: boolean },
  now: Date
): Promise<DataRequest> {
  return prisma.$transaction(async (tx) => {
    const lockKey = `data-export:${subject.userId}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
    const recent = await tx.dataRequest.findFirst({
      where: {
        userId: subject.userId,
        type: "EXPORT",
        handledBy: null,
        requestedAt: { gt: new Date(now.getTime() - EXPORT_INTERVAL_MS) },
        OR: [
          { status: "DONE" },
          {
            status: "RUNNING",
            runStartedAt: {
              gt: new Date(now.getTime() - ERASURE_STALE_RUN_MS),
            },
          },
        ],
      },
      select: { requestedAt: true },
    });
    if (recent) {
      const wait =
        recent.requestedAt.getTime() + EXPORT_INTERVAL_MS - now.getTime();
      throw new TooManyRequestsError(
        "You can download your data once a day. Please try again later.",
        Math.ceil(wait / 1000)
      );
    }
    return tx.dataRequest.create({
      data: {
        userId: subject.userId,
        emailAtRequest: subject.email,
        emailConfirmed: subject.emailConfirmed,
        type: "EXPORT",
        status: "RUNNING",
        runStartedAt: now,
        requestedAt: now,
        dueAt: new Date(now.getTime() + DATA_REQUEST_DUE_MS),
      },
    });
  });
}

export async function exportOwnData(userId: string, now = new Date()) {
  const subject = await ownSubject(userId);
  const { id } = await reserveExport(subject, now);
  let bundle;
  try {
    bundle = await buildDataExport(subject, now);
  } catch (error) {
    // A failed attempt does not use up the day.
    await prisma.dataRequest.deleteMany({ where: { id } });
    throw error;
  }
  await prisma.dataRequest.updateMany({
    where: { id, status: "RUNNING" },
    data: { status: "DONE", doneAt: now },
  });
  return bundle;
}

export async function getOwnErasure(
  userId: string,
  deps: ErasureDeps = defaultErasureDeps
) {
  const subject = await ownSubject(userId);
  const open = await openErasure(userId, subject.email);
  return {
    request: open ? customerView(open) : null,
    blockers: await findErasureBlockers(subject, deps, { live: false }),
  };
}

export async function requestOwnErasure(
  userId: string,
  deps: ErasureDeps = defaultErasureDeps
) {
  const subject = await ownSubject(userId);
  if (await openErasure(userId, subject.email)) {
    throw new ConflictError(
      "You have already asked for your data to be deleted"
    );
  }
  const blockers = await findErasureBlockers(subject, deps);
  if (blockers.length > 0) {
    throw new ConflictError(
      `Your data cannot be deleted yet. ${[...new Set(blockers.map((b) => b.message))].join(" ")}`
    );
  }
  const { request, created } = await createErasure(subject, deps.now());
  if (created)
    await notifyDataErasureRequested(subject.email, request.runAfter!);
  return customerView(request);
}

export async function cancelOwnErasure(userId: string, now = new Date()) {
  const { count } = await prisma.dataRequest.updateMany({
    where: {
      userId,
      type: "ERASE",
      status: { in: ["SCHEDULED", "WAITING", "FAILED"] },
      filesStartedAt: null,
    },
    data: { status: "CANCELLED", waitReason: null, doneAt: now },
  });
  if (count === 0) {
    throw new ConflictError("There is no request that can be cancelled");
  }
}

// -- Admin ------------------------------------------------------------------------------------

export async function listDataRequests(query: ListDataRequestsQuery) {
  const where = query.status ? { status: query.status } : {};
  const [requests, total] = await Promise.all([
    prisma.dataRequest.findMany({
      where,
      // Earliest due first; finished ones have nothing left to be late for.
      orderBy: [{ doneAt: { sort: "desc", nulls: "first" } }, { dueAt: "asc" }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
    prisma.dataRequest.count({ where }),
  ]);
  return {
    requests: requests.map((r) => ({
      ...r,
      canCancel: canCancel(r),
      notCovered: r.emailConfirmed ? [] : [...NOT_COVERED_UNVERIFIED],
    })),
    pagination: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages: Math.ceil(total / query.pageSize),
    },
  };
}

/** A request from someone who wrote to us and has shown that the address is theirs. */
export async function createAdminDataRequest(
  input: CreateDataRequestInput,
  adminId: string,
  now = new Date()
) {
  const user = await prisma.user.findUnique({
    where: { email: input.email },
    select: { id: true },
  });
  const subject = {
    userId: user?.id ?? null,
    email: input.email,
    emailConfirmed: true,
  };
  if (!user && !(await hasRecordsForAddress(subject))) {
    throw new NotFoundError(
      "No data is held for this email address. Nothing was recorded."
    );
  }
  if (input.type === "EXPORT") {
    // Open until the team downloads the copy.
    return prisma.dataRequest.create({
      data: {
        userId: subject.userId,
        emailAtRequest: subject.email,
        emailConfirmed: true,
        type: "EXPORT",
        requestedAt: now,
        dueAt: new Date(now.getTime() + DATA_REQUEST_DUE_MS),
        handledBy: adminId,
      },
    });
  }
  const { request, created } = await createErasure(subject, now, adminId);
  if (!created) {
    if (request.emailConfirmed) {
      throw new ConflictError(
        "An erasure request for this address is already open"
      );
    }
    // The customer asked from the account and has now also shown the address is theirs.
    return prisma.dataRequest.update({
      where: { id: request.id },
      data: { emailConfirmed: true, handledBy: adminId },
    });
  }
  // The person is told at their own address, so a request they did not make can be stopped.
  await notifyDataErasureRequested(subject.email, request.runAfter!);
  return request;
}

async function findRequest(id: string) {
  const request = await prisma.dataRequest.findUnique({ where: { id } });
  if (!request) throw new NotFoundError("Data request not found");
  return request;
}

export async function previewDataRequest(
  id: string,
  deps: ErasureDeps = defaultErasureDeps
) {
  const request = await findRequest(id);
  if (request.type !== "ERASE" || request.status === "DONE") {
    throw new ConflictError("There is nothing to preview for this request");
  }
  return previewErasure(subjectOfRequest(request), deps);
}

export async function exportDataRequest(
  id: string,
  adminId: string,
  now = new Date()
) {
  const request = await findRequest(id);
  if (request.status === "DONE" && request.type === "ERASE") {
    throw new ConflictError("This person's data has been erased");
  }
  if (request.status === "REFUSED" || request.status === "CANCELLED") {
    throw new ConflictError("This request is closed");
  }
  const bundle = await buildDataExport(subjectOfRequest(request), now);
  if (request.type === "EXPORT") {
    await prisma.dataRequest.updateMany({
      where: { id, status: "SCHEDULED" },
      data: { status: "DONE", doneAt: now, handledBy: adminId },
    });
  }
  return bundle;
}

export async function refuseDataRequest(
  id: string,
  reason: string,
  adminId: string,
  now = new Date()
) {
  const request = await findRequest(id);
  const { count } = await prisma.dataRequest.updateMany({
    where: {
      id,
      status: { in: ["SCHEDULED", "WAITING", "FAILED"] },
      filesStartedAt: null,
    },
    data: {
      status: "REFUSED",
      waitReason: reason,
      handledBy: adminId,
      doneAt: now,
    },
  });
  if (count === 0) {
    throw new ConflictError("This request can no longer be refused");
  }
  await notifyDataErasureRefused(request.emailAtRequest, request.type, reason);
}
