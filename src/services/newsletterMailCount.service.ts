// How many newsletter confirmation mails went out in an India day, kept in system_config (one row per day), the
// way teamMailCount.service.ts keeps the team's. Apart from newsletter.service.ts so that the daily email budget
// can read the count without pulling in the sender.
import type { Prisma } from "../generated/prisma/client.js";
import { NEWSLETTER_CONFIRM_KEY_PREFIX } from "../config/newsletter.js";
import { indiaDate } from "./teamMailCount.service.js";

export async function countConfirmationMail(
  db: Prisma.TransactionClient,
  dayStart: Date
): Promise<number> {
  const row = await db.systemConfig.findUnique({
    where: { key: `${NEWSLETTER_CONFIRM_KEY_PREFIX}${indiaDate(dayStart)}` },
    select: { value: true },
  });
  return Number(row?.value ?? 0);
}

/**
 * Adds one confirmation mail to the day's count. The caller holds the email claim lock and has already checked
 * that the budget has room (newsletter.service.ts), so there is no cap here.
 */
export async function reserveConfirmationMail(
  db: Prisma.TransactionClient,
  dayStart: Date
): Promise<void> {
  const key = `${NEWSLETTER_CONFIRM_KEY_PREFIX}${indiaDate(dayStart)}`;
  await db.$executeRaw`
    INSERT INTO "system_config" ("key", "value", "updatedAt")
    VALUES (${key}, '1', NOW())
    ON CONFLICT ("key") DO UPDATE
    SET "value" = ("system_config"."value"::int + 1)::text, "updatedAt" = NOW()`;
}
