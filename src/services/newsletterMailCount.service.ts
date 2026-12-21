// How many newsletter confirmation mails went out in an India day, kept in system_config (one row per day), the
// way teamMailCount.service.ts keeps the team's. Apart from newsletter.service.ts so that the daily email budget
// can read the count without pulling in the sender.
import type { Prisma } from "../generated/prisma/client.js";
import {
  NEWSLETTER_CONFIRM_DAILY_CAP,
  NEWSLETTER_CONFIRM_KEY_PREFIX,
} from "../config/newsletter.js";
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

/** Books one confirmation mail before it is sent; false means today's limit is reached. One statement, so two instances cannot both pass it. */
export async function reserveConfirmationMail(
  db: Prisma.TransactionClient,
  dayStart: Date
): Promise<boolean> {
  const key = `${NEWSLETTER_CONFIRM_KEY_PREFIX}${indiaDate(dayStart)}`;
  const changed = await db.$executeRaw`
    INSERT INTO "system_config" ("key", "value", "updatedAt")
    VALUES (${key}, '1', NOW())
    ON CONFLICT ("key") DO UPDATE
    SET "value" = ("system_config"."value"::int + 1)::text, "updatedAt" = NOW()
    WHERE "system_config"."value"::int + 1 <= ${NEWSLETTER_CONFIRM_DAILY_CAP}::int`;
  return changed === 1;
}
