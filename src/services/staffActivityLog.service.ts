import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { config } from "../config/env.js";
import { DAY_MS, HOUR_MS } from "../config/dataDeletion.js";
import {
  LOG_DAY_UTC_OFFSET,
  MAX_STAFF_FILTER,
  STAFF_LOG_PURGE_BATCH,
  STAFF_LOG_PURGE_MAX_BATCHES,
  STAFF_LOG_RETENTION_DAYS,
} from "../config/staffActivityLog.js";
import { Prisma } from "../generated/prisma/client.js";
import type { ListStaffActivityLogQueryInput } from "../validators/staffActivityLog.schema.js";

// The staff activity log: the page for Master admins and the purge of old rows. Rows are written by
// middlewares/staffActivityLog.ts.

/** One page of the log, newest first, each row with the name and email the staff member has now. */
export async function listStaffActivityLog(
  filters: ListStaffActivityLogQueryInput
) {
  const where: Prisma.StaffActionLogWhereInput = {};
  if (filters.userId !== undefined) where.userId = filters.userId;
  if (filters.route !== undefined) where.route = filters.route;
  if (filters.from !== undefined || filters.to !== undefined) {
    where.createdAt = {};
    if (filters.from !== undefined) {
      where.createdAt.gte = new Date(
        `${filters.from}T00:00:00.000${LOG_DAY_UTC_OFFSET}`
      );
    }
    if (filters.to !== undefined) {
      where.createdAt.lt = new Date(
        new Date(`${filters.to}T00:00:00.000${LOG_DAY_UTC_OFFSET}`).getTime() +
          DAY_MS
      );
    }
  }

  const [rows, total, actors] = await prisma.$transaction([
    prisma.staffActionLog.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (filters.page - 1) * filters.pageSize,
      take: filters.pageSize,
    }),
    prisma.staffActionLog.count({ where }),
    // Everyone who appears in the log, including staff whose access was removed since: the latest row of
    // each account (so its latest role), capped. The cap is a safety bound: accounts beyond it, by user id,
    // are left out of the filter list.
    // One row per account, chosen in the database: Prisma's own `distinct` reads every row and filters in
    // memory, and applies the limit before it.
    prisma.$queryRaw<{ userId: string; role: string }[]>`
      SELECT DISTINCT ON ("userId") "userId", "role"
      FROM "staff_action_log"
      ORDER BY "userId" ASC, "createdAt" DESC
      LIMIT ${Prisma.raw(String(MAX_STAFF_FILTER))}`,
  ]);

  // The log keeps only the id; the name and email are looked up for display, so a renamed account shows
  // its current name and a removed account shows none.
  // The staff filter lists every account found in the log; the same lookup serves the rows.
  const latestRole = new Map<string, { role: string }>();
  for (const actor of actors) {
    if (!latestRole.has(actor.userId))
      latestRole.set(actor.userId, { role: actor.role });
  }
  const userIds = [
    ...new Set([...rows.map((row) => row.userId), ...latestRole.keys()]),
  ];
  const users = userIds.length
    ? await prisma.user.findMany({
        where: { id: { in: userIds } },
        select: { id: true, name: true, email: true },
      })
    : [];
  const byId = new Map(users.map((user) => [user.id, user]));

  // An account that no longer exists is listed by id alone, with the role it had in the log.
  const staff = [...latestRole.entries()]
    .map(([id, seen]) => ({
      id,
      name: byId.get(id)?.name ?? null,
      email: byId.get(id)?.email ?? null,
      role: seen.role,
    }))
    .sort((a, b) =>
      (a.name ?? a.email ?? a.id).localeCompare(b.name ?? b.email ?? b.id)
    );

  return {
    staff,
    entries: rows.map((row) => ({
      ...row,
      userName: byId.get(row.userId)?.name ?? null,
      userEmail: byId.get(row.userId)?.email ?? null,
    })),
    pagination: {
      page: filters.page,
      pageSize: filters.pageSize,
      total,
      totalPages: Math.ceil(total / filters.pageSize),
    },
  };
}

let lastPurgeAt = 0;

/**
 * Sweep (at most hourly): rows older than the retention period. Ships report-only: without STAFF_LOG_PURGE=on it
 * deletes nothing and only logs how many rows are due, so the first real deletion is a deliberate switch.
 * Returns the number of rows deleted (0 while report-only). Deletes at most a few batches per run.
 */
export async function purgeStaffActivityLog(
  now: Date = new Date()
): Promise<number> {
  // The sweeps run every few minutes; the log needs checking about once an hour.
  if (now.getTime() - lastPurgeAt < HOUR_MS) return 0;
  lastPurgeAt = now.getTime();
  const cut = new Date(now.getTime() - STAFF_LOG_RETENTION_DAYS * DAY_MS);

  if (!config.staffLogPurgeEnabled) {
    const due = await prisma.staffActionLog.count({
      where: { createdAt: { lt: cut } },
    });
    if (due > 0) {
      logger.info(
        { due },
        "[Staff log] report only: rows past the retention period, none deleted"
      );
    }
    return 0;
  }

  let deleted = 0;
  for (let i = 0; i < STAFF_LOG_PURGE_MAX_BATCHES; i++) {
    const old = await prisma.staffActionLog.findMany({
      where: { createdAt: { lt: cut } },
      select: { id: true },
      orderBy: { createdAt: "asc" },
      take: STAFF_LOG_PURGE_BATCH,
    });
    if (old.length === 0) break;
    const { count } = await prisma.staffActionLog.deleteMany({
      where: { id: { in: old.map((row) => row.id) } },
    });
    deleted += count;
    if (old.length < STAFF_LOG_PURGE_BATCH) break;
  }

  if (deleted > 0) {
    logger.info(
      { deleted },
      "[Staff log] deleted rows past the retention period"
    );
  }
  return deleted;
}
